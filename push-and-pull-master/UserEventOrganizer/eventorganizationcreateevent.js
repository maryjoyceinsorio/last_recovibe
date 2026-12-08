/**
 * RecoVibe - Unified Create Event Page (Teacher & Event Organizer)
 * Complies with strict role-based access, accessible design, live preview,
 * readiness checks, conflict checking, reusable past events, and robust input rules.
 * Keep in sync with the other role's create event page.
 */
import { app, auth, authReady, db, rtdb, functions, isFirebaseConfigured } from "../UserStudent/firebaseConfig.js";
import { onAuthStateChanged } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { httpsCallable } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-functions.js";
import { ref, onValue, off, update, get, push, set, remove } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js";
import { addDoc, collection, doc, getDoc, getDocs, onSnapshot, or, query, serverTimestamp, setDoc, updateDoc, where } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { deleteObject, getDownloadURL, getStorage, ref as storageRef, uploadBytes } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-storage.js";
import { getStages, resolveApprovalStages } from "../eventWorkflow.js";
import { normalizeVenueName, VENUE_GROUPS } from "../venueNames.js";
import { sortCategories } from "../categorySort.mjs";
import {
  createDocumentUploadSlots,
  createOptionalDocumentUploader,
} from "../documentUpload.js";

const FAVORITES_LIMIT = 5;
const RESERVE_AUTO_APPROVAL_STORAGE_KEY = "recovibe_reserve_auto_approval";
let reserveAutoApprovalStorageWarningLogged = false;

function readReserveAutoApprovalPreference(fallback = true) {
  let localStorageError = null;
  try {
    const stored = localStorage.getItem(RESERVE_AUTO_APPROVAL_STORAGE_KEY);
    if (stored === "true") return true;
    if (stored === "false") return false;
  } catch (error) {
    localStorageError = error;
  }
  if (localStorageError && !reserveAutoApprovalStorageWarningLogged) {
    console.warn(
      "[CreateEvent] Local storage is unavailable for Reserve Auto-Approval; using the default preference:",
      localStorageError,
    );
    reserveAutoApprovalStorageWarningLogged = true;
  }
  return fallback;
}
let reserveAutoApprovalEnabled = readReserveAutoApprovalPreference();
const storage = app ? getStorage(app) : null;

function sanitizeRtdbValue(value) {
  if (Array.isArray(value)) {
    return value
      .filter((entry) => entry !== undefined)
      .map((entry) => sanitizeRtdbValue(entry));
  }
  if (value && typeof value === "object" && !(value instanceof Blob) && !(value instanceof Date)) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, entry]) => entry !== undefined)
        .map(([key, entry]) => [key, sanitizeRtdbValue(entry)]),
    );
  }
  return value;
}

function sanitizeDraftValue(value) {
  if (value === undefined) return null;
  if (typeof value === "number" && !Number.isFinite(value)) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (value && typeof value.toDate === "function" && typeof value.toMillis === "function") {
    const date = value.toDate();
    return date instanceof Date && !Number.isNaN(date.getTime())
      ? date.toISOString()
      : null;
  }
  if (Array.isArray(value)) {
    return value
      .filter((entry) => entry !== undefined)
      .map((entry) => sanitizeDraftValue(entry));
  }
  if (value && typeof value === "object" && !(value instanceof Blob)) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, entry]) => entry !== undefined)
        .map(([key, entry]) => [key, sanitizeDraftValue(entry)]),
    );
  }
  return value;
}

function dataUrlToBlob(dataUrl, mimeType) {
  const [header, encodedData] = String(dataUrl).split(",");
  if (!header || !encodedData) throw new Error("An attached file could not be decoded.");
  const inferredType = header.match(/^data:([^;]+)/)?.[1] || mimeType || "application/octet-stream";
  const binary = atob(encodedData);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return new Blob([bytes], { type: inferredType });
}

function sanitizeStorageFileName(name) {
  return String(name || "attachment")
    .replace(/[\\/:*?"<>|#%]+/g, "_")
    .slice(0, 120);
}

async function uploadEventAttachments(payload, uid) {
  const uploadedRefs = [];
  const uploadedById = new Map();
  const uploadedByFile = new WeakMap();

  async function cleanupUploadedFiles(refs) {
    const results = await Promise.allSettled(refs.map((objectRef) => deleteObject(objectRef)));
    results.forEach((result) => {
      if (result.status === "rejected") {
        console.error("[CreateEvent] Could not clean up an uploaded Storage file:", {
          code: result.reason?.code || "unknown",
          message: result.reason?.message || String(result.reason),
        });
      }
    });
  }

  async function uploadDescriptor(file) {
    const dataUrl = [file.dataUrl, file.url, file.path].find(
      (value) => typeof value === "string" && value.startsWith("data:"),
    );
    const fileBlob = file.fileRef instanceof Blob
      ? file.fileRef
      : dataUrl
        ? dataUrlToBlob(dataUrl, file.mime)
        : null;
    const existingUrl = [file.url, file.path].find(
      (value) => typeof value === "string" && /^(https?:|gs:)/i.test(value),
    );

    let downloadUrl = existingUrl || "";
    let storagePath = file.storagePath || "";
    if (fileBlob) {
      if (!storage) throw new Error("File uploads are currently unavailable.");
      if (fileBlob.size > 10 * 1024 * 1024) {
        throw new Error(`"${file.name || "Attachment"}" exceeds the 10 MB upload limit.`);
      }
      const cached = file.fileRef instanceof Blob
        ? uploadedByFile.get(file.fileRef)
        : uploadedById.get(String(file.id || ""));
      if (cached) {
        downloadUrl = cached;
      } else {
        const timestamp = Date.now();
        const fileName = sanitizeStorageFileName(file.fileName || file.name);
        storagePath = file.slot
          ? `proposals/${uid}/${timestamp}_${sanitizeStorageFileName(file.slot)}_${fileName}`
          : `events/${uid}/attachments/${timestamp}-${crypto.randomUUID()}-${fileName}`;
        const objectRef = storageRef(storage, storagePath);
        try {
          await uploadBytes(objectRef, fileBlob, {
            contentType: file.mimeType || file.mime || fileBlob.type || "application/octet-stream",
          });
          uploadedRefs.push(objectRef);
          downloadUrl = await getDownloadURL(objectRef);
          if (file.fileRef instanceof Blob) uploadedByFile.set(file.fileRef, downloadUrl);
          if (file.id) uploadedById.set(String(file.id), downloadUrl);
        } catch (error) {
          const serverResponse = String(error?.customData?.serverResponse || "");
          const errorDetails = `${error?.message || ""} ${serverResponse}`;
          const bucketNotFound = /\b404\b/i.test(errorDetails);
          const failureReason = bucketNotFound
            ? `Firebase Storage returned 404 for bucket "${storage.app.options.storageBucket}". Provision the project's Storage bucket and retry.`
            : error?.message || "Storage upload failed.";
          console.error("[CreateEvent] Storage upload failed:", {
            code: error?.code || "unknown",
            message: failureReason,
            serverResponse: serverResponse.slice(0, 400),
            fileName: file.name || "",
          });
          throw new Error(`Could not upload "${file.name || "attachment"}": ${failureReason}`, { cause: error });
        }
      }
    } else if (!downloadUrl && (file.fileRef || dataUrl)) {
      throw new Error(`Could not upload "${file.name || "attachment"}": file data is unavailable. Reattach the file and retry.`);
    }

    const cleanFile = { ...file };
    delete cleanFile.fileRef;
    delete cleanFile.dataUrl;
    delete cleanFile.thumbnail;
    if (downloadUrl) {
      cleanFile.url = downloadUrl;
      cleanFile.path = downloadUrl;
      cleanFile.downloadURL = downloadUrl;
      cleanFile.fileName = cleanFile.fileName || cleanFile.name || "attachment";
      cleanFile.fileSize = cleanFile.fileSize ?? cleanFile.size ?? fileBlob?.size ?? 0;
      cleanFile.mimeType = cleanFile.mimeType || cleanFile.mime || fileBlob?.type || "application/octet-stream";
      cleanFile.uploadedAt = cleanFile.uploadedAt || new Date().toISOString();
      if (storagePath) cleanFile.storagePath = storagePath;
    } else {
      if (typeof cleanFile.path === "string" && cleanFile.path.startsWith("data:")) delete cleanFile.path;
      if (typeof cleanFile.url === "string" && cleanFile.url.startsWith("data:")) delete cleanFile.url;
    }
    return cleanFile;
  }

  async function visit(value) {
    if (Array.isArray(value)) {
      const result = [];
      for (const item of value) result.push(await visit(item));
      return result;
    }
    if (!value || typeof value !== "object" || value instanceof Date || value instanceof Blob) return value;
    if (value.fileRef || value.dataUrl || value.url || value.path) return uploadDescriptor(value);
    const result = {};
    for (const [key, item] of Object.entries(value)) {
      result[key] = await visit(item);
    }
    return result;
  }

  try {
    return { payload: await visit(payload), uploadedRefs };
  } catch (error) {
    await cleanupUploadedFiles(uploadedRefs);
    throw error;
  }
}

function redactSubmissionPayloadForLog(value, key = "") {
  if (/(email|phone|contact|organizer|createdBy|uid|path|url|token|auth)/i.test(key)) {
    return value == null || value === "" ? value : "[REDACTED]";
  }
  if (Array.isArray(value)) {
    return value.map((entry) => redactSubmissionPayloadForLog(entry));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([entryKey, entryValue]) => [
        entryKey,
        redactSubmissionPayloadForLog(entryValue, entryKey),
      ]),
    );
  }
  return value;
}

const DEFAULT_APPROVAL_STAGES = [
  { id: "stage-1", name: "Organization Adviser", reviewer: "Organization Adviser", required: true },
  { id: "stage-2", name: "Laboratory Head, Property Custodian, Administrative Officer", reviewer: "Laboratory Head, Property Custodian, Administrative Officer", required: true },
  { id: "stage-3", name: "Head of Academic Programs, QAC Coordinator (HAP)", reviewer: "Head of Academic Programs, QAC Coordinator (HAP)", required: true },
  { id: "stage-4", name: "OSAS", reviewer: "OSAS", required: true },
];
function normalizeApprovalStages(stages) {
  const source = Array.isArray(stages) && stages.length ? stages : DEFAULT_APPROVAL_STAGES;
  return source
    .filter((stage) => stage && typeof stage === "object" && !Array.isArray(stage))
    .map((stage, index) => {
      const id = String(stage.id || stage.key || "").trim();
      const name = String(stage.name || stage.label || "").trim()
        .replace(/Property Cuspdian/gi, "Property Custodian");
      const reviewer = String(stage.reviewer || stage.name || stage.label || "")
        .trim()
        .replace(/Property Cuspdian/gi, "Property Custodian");
      return {
        ...stage,
        id: id || `stage-${index + 1}`,
        name: name || `Stage ${index + 1}`,
        reviewer: reviewer || name || `Stage ${index + 1}`,
        reviewerName: String(stage.reviewerName || stage.reviewer || stage.name || stage.label || "").trim(),
        reviewerEmail: String(stage.reviewerEmail || stage.email || "").trim().toLowerCase(),
        required: typeof stage.required === "boolean" ? stage.required : true,
        order: index,
        aliases: Array.isArray(stage.aliases)
          ? stage.aliases.filter((alias) => typeof alias === "string").map((alias) => alias.trim()).filter(Boolean)
          : [],
      };
    });
}

let systemApprovalStages = normalizeApprovalStages(DEFAULT_APPROVAL_STAGES);
let approvalSettingsSnapshot = {
  approvalStages: systemApprovalStages,
  approvalStagesByOrg: {},
};
let systemApprovalStagesSource = "default";

function loadCachedApprovalStages() {
  try {
    const cachedSettings = localStorage.getItem("recovibeSystemSettings");
    if (cachedSettings) {
      const parsedSettings = JSON.parse(cachedSettings);
      if (parsedSettings && typeof parsedSettings === "object") {
        approvalSettingsSnapshot = parsedSettings;
      }
    }
    const cached = localStorage.getItem("recovibe_approval_stages");
    if (cached) {
      const parsed = JSON.parse(cached);
      if (Array.isArray(parsed) && parsed.length > 0) {
        approvalSettingsSnapshot.approvalStages = parsed;
      }
    }
    systemApprovalStages = normalizeApprovalStages(
      resolveApprovalStages(approvalSettingsSnapshot, "").stages,
    );
  } catch {}
}
loadCachedApprovalStages();

const PARTNER_ORGS_POOL = [
  { id: "aces", name: "ACES", subtitle: "Association of Computer Engineering Students" },
  { id: "csc", name: "CSC", subtitle: "Central Student Council" },
  { id: "hrss", name: "HRSS", subtitle: "Human Resource Students Society" },
  { id: "ibits", name: "IBITS", subtitle: "Institute of Bachelors in Information Technology Studies" },
  { id: "piie", name: "PIIE", subtitle: "Philippine Institute of Industrial Engineers – PUP Biñan Student Chapter" },
  { id: "sms", name: "SMS", subtitle: "Samahan ng mga Mag-aaral ng Sikolohiya" },
  { id: "yes", name: "YES", subtitle: "Young Educators' Society" },
];

const TARGET_ORGANIZATIONS = ["ACES", "HRSS", "IBITS", "PIIE", "SMS", "YES"];

let partnerOrgsPool = [...PARTNER_ORGS_POOL];
let configuredOrganizationRecords = [];

function getCanonicalPartnerOrganization(value) {
  const key = String(value || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  const canonicalKey = key === "PIEE" ? "PIIE" : key;
  return PARTNER_ORGS_POOL.find(
    (organization) => organization.name === canonicalKey,
  ) || null;
}

function normalizePartnerOrganizations() {
  return [...PARTNER_ORGS_POOL];
}

function loadCachedOrganizations() {
  try {
    const cached = localStorage.getItem("recovibe_organizations");
    if (cached) {
      const parsed = JSON.parse(cached);
      if (Array.isArray(parsed) && parsed.length > 0) {
        configuredOrganizationRecords = parsed;
        partnerOrgsPool = normalizePartnerOrganizations(parsed);
      }
    }
  } catch {}
}
loadCachedOrganizations();

(function initCreateEventModule() {
  "use strict";

  // Ensure page explicitly runs in light theme matching Photo 3 & 4
  try {
    document.documentElement.setAttribute("data-theme", "light");
    if (document.body) {
      document.body.classList.remove("dark-mode");
    }
  } catch (e) {}

  // 1. Detect Context & Page
  const isOrganizerPage = /EventOrganizerCreateEvent\.html$/i.test(location.pathname);
  const root = document.getElementById("createEventRoot");
  if (!root) {
    console.error("Root element #createEventRoot not found.");
    return;
  }
  let pageLoadSignaled = false;
  const signalCreateEventPageReady = () => {
    if (pageLoadSignaled) return;
    pageLoadSignaled = true;
    window.dispatchEvent(new Event("page-data-ready"));
  };
  root.setAttribute("data-theme", "light");
  root.hidden = false;

  // Check URL parameters for explicit unauthorized testing (e.g. ?role=Student or ?role=Admin)
  const urlParams = new URLSearchParams(location.search);
  const queryRole = urlParams.get("role")?.toLowerCase();
  const queryUnauthorized = urlParams.get("unauthorized");

  if (queryUnauthorized === "true" || (queryRole && ["student", "admin", "superadmin"].includes(queryRole))) {
    renderUnauthorized("Access Restricted", "This page is strictly reserved for Teachers and Event Organizers. You do not have permission to create events.");
    return;
  }

  // 2. Identify Role & Profiles with Safe Fallbacks
  const teacherId = localStorage.getItem("recovibeTeacherId");
  const teacherProfile = readJSON("recovibeCurrentTeacher", null) || readJSON("recovibeTeacher", null) || {};
  const organizerId = localStorage.getItem("recovibeOrganizerId");
  const organizerProfile = readJSON("recovibeOrganizerProfile", null) || readJSON("recovibeOrganizer", null) || {};

  const currentRole = isOrganizerPage ? "Event Organizer" : "Teacher";

  const userIdentifier = isOrganizerPage
    ? String(organizerId || organizerProfile.id || organizerProfile.email || "").trim()
    : String(teacherId || teacherProfile.id || teacherProfile.email || "").trim();

  const teacherName = String(teacherProfile.name || teacherProfile.fullName || "").trim();
  const organizerOrgName = String(organizerProfile.organization || organizerProfile.orgName || organizerProfile.name || "").trim();
  function getOrganizationAcronym(value) {
    const normalized = String(value || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
    const organization = PARTNER_ORGS_POOL.find((item) =>
      [item.id, item.name, item.subtitle].some(
        (candidate) => String(candidate || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "") === normalized,
      ),
    );
    return organization?.name || "";
  }
  let organizerOrganizationIdentifier = getOrganizerOrganizationIdentifier(organizerProfile);
  const organizerDisplayValue = isOrganizerPage
    ? [
        organizerProfile.organizationCode,
        organizerProfile.orgCode,
        organizerProfile.organizationId,
        organizerProfile.orgId,
        organizerProfile.organization,
        organizerProfile.organizationName,
        organizerProfile.orgName,
        organizerOrgName,
      ].map(getOrganizationAcronym).find(Boolean) || organizerOrgName
    : teacherName;
  let organizerAccountProfileUid = "";
  let organizerAccountProfilePromise = null;
  let verifiedOrganizerAccountProfile = null;
  let refreshAudienceControls = null;

  const readOnlyOrganizerValue = isOrganizerPage ? organizerOrgName : teacherName;
  function getAutomaticEventSource() {
    if (isOrganizerPage) {
      if (getCanonicalOrganizationCode(organizerOrganizationIdentifier || organizerOrgName) === "CSC") {
        return "CSC";
      }
      return "Organization";
    }
    return "Teachers / Faculty";
  }
  const defaultEventSource = getAutomaticEventSource();

  function normalizeEventSource(src) {
    if (!src) return defaultEventSource;
    if (["Academic Organization", "Non-Academic Organization", "Student Council", "Organization"].includes(src)) {
      return "Organization";
    }
    return src;
  }

  function normalizeTargetAudience(value) {
    const normalized = String(value || "").trim().toLowerCase().replace(/[^a-z]/g, "");
    if (normalized.includes("mixed")) return "Mixed Audience";
    if (normalized.includes("organizationmembers")) return "Organization Members Only";
    return "Open to All";
  }

  function getOrganizerOrganizationIdentifier(profile) {
    const values = [
      profile?.organizationId,
      profile?.orgId,
      profile?.organizationCode,
      profile?.orgCode,
      profile?.org,
      profile?.organization,
      profile?.organizationName,
      profile?.orgName,
    ];
    for (const value of values) {
      const code = getCanonicalOrganizationCode(value);
      if (code) return code;
    }
    return "";
  }

  function getCanonicalOrganizationCode(value) {
    if (value && typeof value === "object") {
      return getCanonicalOrganizationCode(
        value.organizationCode ||
        value.orgCode ||
        value.organizationId ||
        value.orgId ||
        value.code ||
        value.id ||
        value.acronym ||
        value.name ||
        value.organizationName ||
        value.orgName ||
        "",
      );
    }
    const key = String(value || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (!key) return "";
    if (key === "PIIE" || key === "PIEE" ||
        key.includes("PHILIPPINEINSTITUTEOFINDUSTRIALENGINEERS")) return "PIIE";
    const configuredOrganization = [
      ...configuredOrganizationRecords,
      ...partnerOrgsPool,
    ].find((organization) => {
      const aliases = typeof organization === "string"
        ? [organization]
        : [
            organization?.organizationCode,
            organization?.orgCode,
            organization?.organizationId,
            organization?.orgId,
            organization?.code,
            organization?.id,
            organization?.acronym,
            organization?.organization?.organizationCode,
            organization?.organization?.orgCode,
            organization?.organization?.code,
            organization?.organization?.id,
            organization?.name,
            organization?.organization,
            organization?.organizationName,
            organization?.orgName,
            organization?.subtitle,
          ];
      return aliases.some((candidate) =>
        String(candidate || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "") === key,
      );
    });
    if (!configuredOrganization) return key;
    if (typeof configuredOrganization === "string") {
      return configuredOrganization.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
    }
    const nestedOrganization = configuredOrganization.organization;
    return String(
      configuredOrganization.organizationCode ||
      configuredOrganization.orgCode ||
      configuredOrganization.organizationId ||
      configuredOrganization.orgId ||
      configuredOrganization.code ||
      configuredOrganization.id ||
      configuredOrganization.acronym ||
      nestedOrganization?.organizationCode ||
      nestedOrganization?.orgCode ||
      nestedOrganization?.code ||
      nestedOrganization?.id ||
      (typeof nestedOrganization === "string" ? nestedOrganization : "") ||
      configuredOrganization.name ||
      key,
    ).trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  }

  function getOrganizationMatchKeys(value) {
    const normalized = String(
      value && typeof value === "object"
        ? value.organizationCode ||
          value.orgCode ||
          value.organizationId ||
          value.orgId ||
          value.code ||
          value.id ||
          value.acronym ||
          value.name ||
          value.organizationName ||
          value.orgName ||
          ""
        : value || "",
    ).trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
    const keys = new Set([
      getCanonicalOrganizationCode(value),
      normalized,
    ].filter(Boolean));
    const eoCodeSuffix = normalized.match(/^EO\d+([A-Z][A-Z0-9]*)$/);
    if (eoCodeSuffix) keys.add(eoCodeSuffix[1]);
    return keys;
  }

  function getTargetOrganizationOptions() {
    const configuredValues = [
      ...configuredOrganizationRecords,
      ...partnerOrgsPool,
    ].flatMap((organization) => typeof organization === "string"
      ? [organization]
      : [
          organization?.organizationCode,
          organization?.orgCode,
          organization?.organizationId,
          organization?.orgId,
          organization?.code,
          organization?.id,
          organization?.acronym,
          organization?.name,
          organization?.organization,
        ]);
    const ownOrganization = isOrganizerPage
      ? getCanonicalOrganizationCode(organizerOrganizationIdentifier)
      : "";
    return [...new Set([
      ...TARGET_ORGANIZATIONS,
      ...configuredValues,
      ownOrganization,
      ...(Array.isArray(state?.targetOrganizations) ? state.targetOrganizations : []),
    ].map(getCanonicalOrganizationCode).filter(Boolean))];
  }

  function ensureTargetOrganizationOption(value) {
    const code = getCanonicalOrganizationCode(value);
    const container = document.querySelector("#wrap-targetDepartments .ce-audience-options");
    if (!code || !container) return;
    const inputs = [...container.querySelectorAll(".ce-target-organization")];
    const matchingInput = inputs.find((input) =>
      getCanonicalOrganizationCode(input.value) === code,
    );
    if (matchingInput) {
      if (matchingInput.value !== code) {
        matchingInput.value = code;
        const label = matchingInput.closest("label");
        label?.replaceChildren(matchingInput, document.createTextNode(` ${code}`));
      }
      return;
    }
    const label = document.createElement("label");
    const input = document.createElement("input");
    input.type = "checkbox";
    input.className = "ce-target-organization";
    input.value = code;
    input.checked = (state.targetOrganizations || []).some((organization) =>
      getCanonicalOrganizationCode(organization) === code,
    );
    label.append(input, document.createTextNode(` ${code}`));
    container.appendChild(label);
  }

  function syncOrganizerTargetOrganization() {
    if (!isOrganizerPage) return;
    const code = getCanonicalOrganizationCode(organizerOrganizationIdentifier);
    if (!code) return;
    ensureTargetOrganizationOption(code);
    refreshAudienceControls?.();
  }

  function loadOrganizerAccountProfile(organizerUid) {
    if (!organizerUid) return Promise.reject(new Error("Sign in before loading your organizer profile."));
    if (organizerAccountProfileUid !== organizerUid) {
      organizerAccountProfileUid = organizerUid;
      organizerAccountProfilePromise = null;
      verifiedOrganizerAccountProfile = null;
      organizerOrganizationIdentifier = "";
    }
    if (!organizerAccountProfilePromise) {
      organizerAccountProfilePromise = Promise.resolve()
        .then(() => {
          if (!db) throw new Error("Event services are currently unavailable.");
          return getDoc(doc(db, "adminUser", organizerUid));
        })
        .then((profileSnapshot) => {
          if (!profileSnapshot.exists()) {
            throw new Error("Your organizer account profile could not be verified. Contact an administrator.");
          }
          const profile = profileSnapshot.data() || {};
          verifiedOrganizerAccountProfile = profile;
          const role = String(profile.role || profile.userRole || "")
            .trim()
            .toLowerCase()
            .replace(/[\s_-]+/g, "");
          if (!["eventorganizer", "organizer", "eo"].includes(role)) {
            throw new Error("Your account is not authorized to submit events as an organizer.");
          }
          organizerOrganizationIdentifier = getOrganizerOrganizationIdentifier(profile);
          applyApprovalStagesForOrganization(organizerOrganizationIdentifier);
          syncOrganizerTargetOrganization();
          return profile;
        })
        .catch((error) => {
          if (organizerAccountProfileUid === organizerUid) {
            organizerOrganizationIdentifier = "";
            verifiedOrganizerAccountProfile = null;
            organizerAccountProfilePromise = null;
            renderApprovers();
          }
          throw error;
        });
    }
    return organizerAccountProfilePromise;
  }

  async function getOrganizerOrganizationCode(organizerUid) {
    const profile = await loadOrganizerAccountProfile(organizerUid);
    const organizationCode = getCanonicalOrganizationCode(
      profile.organizationCode ||
      profile.orgCode ||
      profile.organizationId ||
      profile.orgId ||
      profile.org ||
      profile.organization ||
      profile.organizationName ||
      profile.orgName ||
      "",
    );
    if (!organizationCode) {
      throw new Error("Your organizer profile must have an organization assigned before submitting an event.");
    }
    return organizationCode;
  }

  function getTeacherOrganizationCode(teacherUid) {
    if (String(teacherProfile.uid || "").trim() !== String(teacherUid || "").trim()) {
      throw new Error("Sign in again before submitting an event.");
    }
    const organizationCode = getCanonicalOrganizationCode(
      teacherProfile.organizationCode ||
      teacherProfile.orgCode ||
      teacherProfile.organizationId ||
      teacherProfile.orgId ||
      teacherProfile.org ||
      teacherProfile.organization ||
      teacherProfile.organizationName ||
      teacherProfile.orgName ||
      "",
    );
    if (!organizationCode) {
      throw new Error("Your teacher profile must have an organization assigned before submitting an event.");
    }
    return organizationCode;
  }

  const storageKeyEvents = isOrganizerPage ? "recovibeOrganizerEvents" : "recovibeTeacherEvents";
  const redirectListUrl = isOrganizerPage ? "EventOrganizerMyEvents.html" : "TeacherMyEvent.html";

  let currentAuthUid = auth?.currentUser?.uid || userIdentifier;

  function getEffectiveUid() {
    return auth?.currentUser?.uid || currentAuthUid || userIdentifier;
  }

  let reuseLibrary = {};
  let activeReuseListenerRef = null;
  let activeEventRecordsUnsubscribe = null;
  let activeConfirmationTriggerBtn = null;
  const undoTimeouts = new Map();
  let sharedEventRecords = [];
  let sharedEventRecordsLoaded = false;
  let sharedReuseLibraryLoaded = false;
  let sharedEventRecordsError = null;
  let sharedReuseLibraryError = null;
  let sharedLibraryLoadTimeout = null;

  function updateExistingLibraryLoadState() {
    state.reuseLoading = !(sharedEventRecordsLoaded && sharedReuseLibraryLoaded);
    state.reuseError = sharedEventRecordsError || sharedReuseLibraryError;
    if (!state.reuseLoading && sharedLibraryLoadTimeout) {
      clearTimeout(sharedLibraryLoadTimeout);
      sharedLibraryLoadTimeout = null;
    }
    if (state.mode === "existing") {
      refreshExistingEventsLists();
    }
  }

  function startSharedLibraryLoadTimeout() {
    if (sharedLibraryLoadTimeout) clearTimeout(sharedLibraryLoadTimeout);
    sharedLibraryLoadTimeout = setTimeout(() => {
      if (!sharedEventRecordsLoaded) {
        sharedEventRecordsLoaded = true;
        sharedEventRecordsError = new Error("Shared event records did not load in time.");
      }
      if (!sharedReuseLibraryLoaded) {
        sharedReuseLibraryLoaded = true;
        sharedReuseLibraryError = new Error("Shared event preferences did not load in time.");
      }
      updateExistingLibraryLoadState();
    }, 10000);
  }
  // System Settings
  const systemSettings = readJSON("recovibeSystemSettings", {}) || {};
  const isCancelledEventReschedule = isOrganizerPage &&
    urlParams.get("reschedule") === "1";
  const requireApproval = isCancelledEventReschedule ||
    systemSettings.requireApprovalForNewEvents !== false;
  const registrationEnabled = systemSettings.registrationEnabled !== false;

  // Manila Date & Timezone Helpers (Never derive local day from toISOString)
  function getManilaDateInfo() {
    const now = new Date();
    const formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Manila",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    const dateStr = formatter.format(now); // e.g. "2026-10-13"
    const [year, month, day] = dateStr.split("-").map(Number);
    const currentYear = year;
    const maxYear = currentYear + 2;
    const lastDayOfMaxMonth = new Date(Date.UTC(maxYear, month, 0)).getUTCDate();
    const maxDateStr = [
      maxYear,
      String(month).padStart(2, "0"),
      String(Math.min(day, lastDayOfMaxMonth)).padStart(2, "0"),
    ].join("-");
    return {
      todayStr: dateStr,
      currentYear,
      maxYear,
      maxDateStr,
    };
  }

  function getManilaDateTimeString(timestamp = Date.now()) {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Manila",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date(timestamp));
    const value = (type) => parts.find((part) => part.type === type)?.value || "";
    return `${value("year")}-${value("month")}-${value("day")}T${value("hour")}:${value("minute")}`;
  }

  function getManilaCurrentMinutes() {
    const now = new Date();
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "Asia/Manila",
      hour12: false,
      hour: "numeric",
      minute: "numeric",
    }).formatToParts(now);
    const h = parseInt(parts.find((p) => p.type === "hour").value, 10);
    const m = parseInt(parts.find((p) => p.type === "minute").value, 10);
    return h * 60 + m;
  }

  // 3. Dropdown & Constant Data
  const EVENT_SOURCES = [
    "PUP Official",
    "CSC",
    "Teachers / Faculty",
    "Organization",
    "External",
  ];

  function getEventStartTimeValue() {
    const dailyStart = document.getElementById("dailySchedule")?.value === "Different time by day"
      ? document.querySelector(
          "#dailyScheduleList .ce-daily-schedule-row .ce-daily-start-input",
        )?.value
      : "";
    return dailyStart || document.getElementById("timeStart")?.value || "08:00 AM";
  }

  function getEventStartDateTime(eventDateStr, eventStartTime = getEventStartTimeValue()) {
    if (!eventDateStr) return "";
    let startMinutes = parseTimeInMinutes(eventStartTime);
    if (startMinutes === null) {
      const twentyFourHourTime = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(
        String(eventStartTime || "").trim(),
      );
      if (twentyFourHourTime) {
        startMinutes = Number(twentyFourHourTime[1]) * 60 + Number(twentyFourHourTime[2]);
      }
    }
    if (startMinutes === null) return "";
    const hours = String(Math.floor(startMinutes / 60)).padStart(2, "0");
    const minutes = String(startMinutes % 60).padStart(2, "0");
    return `${eventDateStr}T${hours}:${minutes}`;
  }

  function parseCreateEventDateTime(value) {
    try {
      const text = String(value || "").trim();
      if (!text) return NaN;
      const localDateTime =
        /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(:\d{2})?$/.exec(text);
      return Date.parse(
        localDateTime
          ? `${localDateTime[1]}${localDateTime[2] || ":00"}+08:00`
          : text,
      );
    } catch (error) {
      console.warn("[CreateEvent] Could not parse date and time:", error);
      return NaN;
    }
  }

  function getRegistrationWindowErrors(requiredFields = false) {
    const form = document.getElementById("createEventMainForm");
    const errors = {};
    if (!form) return errors;
    const isRequired = (field) =>
      requiredFields === true || Boolean(requiredFields?.has?.(field));

    const registrationStartValue = form.registrationStart?.value || "";
    const registrationEndValue =
      form.registrationEnd?.value ?? form.registrationDeadline?.value ?? "";
    const eventDate = form.eventDate?.value || "";
    const eventStartTime =
      form.dailySchedule?.value === "Different time by day"
        ? document.querySelector(
            "#dailyScheduleList .ce-daily-schedule-row .ce-daily-start-input",
          )?.value
        : form.timeStart?.value;
    const eventStartValue =
      eventDate && eventStartTime
        ? getEventStartDateTime(eventDate, eventStartTime)
        : "";
    const registrationStart = parseCreateEventDateTime(registrationStartValue);
    const registrationEnd = parseCreateEventDateTime(registrationEndValue);
    const eventStart = parseCreateEventDateTime(eventStartValue);

    if (!registrationStartValue) {
      if (isRequired("registrationStart")) {
        errors.registrationStart = "Registration start date and time is required.";
      }
    } else if (!Number.isFinite(registrationStart)) {
      errors.registrationStart = "Please enter a valid registration start date and time.";
    } else if (registrationStart < Date.now()) {
      errors.registrationStart =
        "Registration cannot start in the past. Select a future date and time.";
    } else if (
      Number.isFinite(eventStart) &&
      registrationStart >= eventStart
    ) {
      errors.registrationStart =
        "Registration Start must be before the event begins.";
    }

    if (!registrationEndValue) {
      if (isRequired("registrationEnd")) {
        errors.registrationEnd = "Registration end date and time is required.";
      }
    } else if (!Number.isFinite(registrationEnd)) {
      errors.registrationEnd = "Please enter a valid registration end date and time.";
    } else if (
      Number.isFinite(eventStart) &&
      registrationEnd > eventStart
    ) {
      errors.registrationEnd =
        "Registration End cannot exceed the actual event start time.";
    } else if (
      Number.isFinite(registrationStart) &&
      registrationEnd < registrationStart
    ) {
      errors.registrationEnd =
        "Registration End cannot be earlier than Registration Start.";
    }

    return errors;
  }

  function calculateAutoRegistrationEnd(eventDateStr, eventStartTime) {
    return getEventStartDateTime(eventDateStr, eventStartTime);
  }

  function calculateMaxRegistrationEnd(eventDateStr, eventStartTime) {
    return getEventStartDateTime(eventDateStr, eventStartTime);
  }

  function syncRegistrationDeadlineWithEventStart() {
    const eventDate = document.getElementById("eventDate")?.value;
    const registrationEnd = document.getElementById("registrationEnd");
    if (!eventDate || !registrationEnd) return;

    const maxEnd = calculateMaxRegistrationEnd(eventDate);
    registrationEnd.max = maxEnd;
    if (
      !state.deadlineManuallyEdited ||
      (maxEnd && registrationEnd.value > maxEnd)
    ) {
      state.deadlineManuallyEdited = false;
      registrationEnd.value = calculateAutoRegistrationEnd(eventDate);
      const deadlineInput = document.getElementById("registrationDeadline");
      if (deadlineInput) deadlineInput.value = registrationEnd.value;
    }

    updateAllReadinessChecks();
    updateLivePreview();
  }

  function getDefaultEventDate(todayStr) {
    if (!todayStr) return "";
    const [y, m, d] = todayStr.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    dt.setUTCDate(dt.getUTCDate() + 3);
    const ty = dt.getUTCFullYear();
    const tm = String(dt.getUTCMonth() + 1).padStart(2, "0");
    const td = String(dt.getUTCDate()).padStart(2, "0");
    return `${ty}-${tm}-${td}`;
  }

  const CATEGORIES = [
    "Academic & Learning",
    "Tech & Innovation",
    "Leadership & Career",
    "Sports & Fitness",
    "Music & Entertainment",
    "Orgs & Student Acts",
    "Social Events",
    "Community & Outreach",
    "Competitions",
    "Seminars & Workshops",
    "Arts & Culture",
    "University & Campuses",
  ];

  // Target Year Level: Default "All Levels"
  const TARGET_YEARS = [
    "1st Year",
    "2nd Year",
    "3rd Year",
    "4th Year",
    "Ladderize",
  ];
  const ATTENDANCE_REQUIREMENTS = new Set(["optional", "required"]);
  function normalizeAttendanceRequirement(value) {
    const normalized = String(value || "").trim().toLowerCase().replace(/[\s-]+/g, "_");
    if (normalized === "standard" || normalized === "highly_encouraged") return "optional";
    return ATTENDANCE_REQUIREMENTS.has(normalized) ? normalized : "";
  }
  function attendanceRequirementForEvent(event) {
    return normalizeAttendanceRequirement(event?.attendanceRequirement) ||
      (event?.attendanceRequired === false ? "optional" : "required");
  }
  function isLegacyHighlyEncouragedEvent(event) {
    const requirement = String(event?.attendanceRequirement || "")
      .trim()
      .toLowerCase()
      .replace(/[\s-]+/g, "_");
    const hasSplitAttendanceFields =
      typeof event?.attendanceHighlyEncouraged === "boolean" ||
      Array.isArray(event?.highlyEncouragedYearLevels);
    return requirement === "highly_encouraged" && !hasSplitAttendanceFields;
  }
  function attendanceHighlyEncouragedForEvent(event) {
    return typeof event?.attendanceHighlyEncouraged === "boolean"
      ? event.attendanceHighlyEncouraged
      : String(event?.attendanceRequirement || "")
        .trim()
        .toLowerCase()
        .replace(/[\s-]+/g, "_") === "highly_encouraged";
  }
  function normalizeAttendanceTargetYearLevels(values) {
    if (!Array.isArray(values)) return [];
    return [...new Set(values.map((year) => String(year).trim()).filter((year) =>
      TARGET_YEARS.includes(year),
    ))];
  }
  function attendanceTargetYearLevelsForEvent(event) {
    if (isLegacyHighlyEncouragedEvent(event)) return [];
    return normalizeAttendanceTargetYearLevels(event?.attendanceTargetYearLevels);
  }
  function highlyEncouragedYearLevelsForEvent(event) {
    if (Array.isArray(event?.highlyEncouragedYearLevels)) {
      return normalizeAttendanceTargetYearLevels(event.highlyEncouragedYearLevels);
    }
    if (!isLegacyHighlyEncouragedEvent(event)) return [];
    const legacyYears = normalizeAttendanceTargetYearLevels(event?.attendanceTargetYearLevels);
    return legacyYears.length ? legacyYears : [...TARGET_YEARS];
  }
  function getSelectedHighlyEncouragedYearLevels() {
    return normalizeAttendanceTargetYearLevels(
      [...document.querySelectorAll(".ce-highly-encouraged-year:checked")]
        .map((input) => input.value),
    );
  }
  function getSelectedTargetYearLevels() {
    return normalizeAttendanceTargetYearLevels(
      [...document.querySelectorAll(".ce-target-year:checked")]
        .map((input) => input.value),
    );
  }
  function resolveAttendanceTargetYearLevels() {
    return normalizeAttendanceRequirement(
      document.getElementById("attendanceRequirement")?.value,
    ) === "required"
      ? getSelectedTargetYearLevels()
      : [];
  }
  function syncHighlyEncouragedYearLevels() {
    const participation = normalizeAttendanceRequirement(
      document.getElementById("attendanceRequirement")?.value,
    );
    const requiredYears = getSelectedTargetYearLevels();
    const requiredAllYears = participation === "required" && requiredYears.length === 0;
    const requiredYearSet = new Set(
      participation === "required" && !requiredAllYears ? requiredYears : [],
    );
    const yearInputs = [...document.querySelectorAll(".ce-highly-encouraged-year")];
    yearInputs.forEach((input) => {
      input.disabled = requiredAllYears || requiredYearSet.has(input.value);
      if (input.disabled) input.checked = false;
    });

    const toggle = document.getElementById("attendanceHighlyEncouraged");
    const group = document.getElementById("wrap-highlyEncouragedYearLevels");
    const hasEligibleYears = yearInputs.some((input) => !input.disabled);
    if (toggle) {
      toggle.disabled = !hasEligibleYears;
      if (toggle.disabled) toggle.checked = false;
      state.attendanceHighlyEncouraged = toggle.checked;
    }
    if (group) group.hidden = !toggle?.checked;
    state.highlyEncouragedYearLevels = getSelectedHighlyEncouragedYearLevels();
    if (!toggle?.checked) clearFieldError("highlyEncouragedYearLevels");
  }
  const TARGET_DEPARTMENTS = [
    "BSCpE",
    "BSBA-HRM",
    "BSIT",
    "DIT",
    "BSIE",
    "BSP",
    "BEEd",
    "BSEd",
  ];
  const ORGANIZATION_DEPARTMENT_MAP = {
    ibits: "BSIT",
    instituteofbachelorsininformationtechnologystudies: "BSIT",
    aces: "BSCPE",
    associationofcomputerengineeringstudents: "BSCPE",
    piie: "BSIE",
    piee: "BSIE",
    philippineinstituteofindustrialengineers: "BSIE",
    yes: "BSBA",
    youngentrepreneurssociety: "BSBA",
    sms: "BSBA",
    societyofmanagementstudents: "BSBA",
    hrss: "BSBA HRM",
    humanresourcestudentssociety: "BSBA HRM",
  };
  const normalizeDepartmentKey = (value) =>
    String(value || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
  const getOrganizationDepartment = (value) => {
    const key = normalizeDepartmentKey(value);
    if (!key) return "";
    const directMatch = ORGANIZATION_DEPARTMENT_MAP[key];
    if (directMatch) return directMatch;
    const alias = Object.keys(ORGANIZATION_DEPARTMENT_MAP).find(
      (organizationKey) => key.endsWith(organizationKey) ||
        (organizationKey.length > 8 && key.includes(organizationKey)),
    );
    return alias ? ORGANIZATION_DEPARTMENT_MAP[alias] : "";
  };
  const normalizeTargetDepartment = (value) => {
    const key = normalizeDepartmentKey(value);
    const directMatch = TARGET_DEPARTMENTS.find(
      (department) => normalizeDepartmentKey(department) === key,
    );
    if (directMatch) return directMatch;
    if (["bssecondary", "bsedsecondary"].includes(key)) return "BSED Secondary";
    if (["bselementaryeducation", "bsedelementary", "bsedelementaryelem"].includes(key)) {
      return "BSED Elementary (Elem)";
    }
    if (["bsbahrm", "bsbshrm"].includes(key) || key.includes("humanresourcemanagement")) {
      return "BSBA HRM";
    }
    if (key.includes("socialscience")) return "BSED Social Science";
    if (key.includes("psychology")) return "BS Psychology";
    if (key.includes("computerengineering")) return "BSCPE";
    if (key.includes("informationtechnology")) return "BSIT";
    if (key.includes("industrial")) return "BSIE";
    if (key.includes("officeadministration")) return "BSOA";
    if (key.includes("hospitality")) return "BSHM";
    if (key.includes("businessadministration")) return "BSBA";
    return "";
  };
  function getOrganizingDepartment() {
    const profile = isOrganizerPage ? organizerProfile : teacherProfile;
    const departmentValues = [
      profile.departmentCode,
      profile.department,
      profile.course,
    ];
    for (const value of departmentValues) {
      const department = normalizeTargetDepartment(value);
      if (department) return department;
    }
    const organizationValues = [
      profile.organizationCode,
      profile.orgCode,
      profile.organization,
      profile.organizationName,
      profile.orgName,
      isOrganizerPage ? organizerOrgName : "",
    ];
    for (const value of organizationValues) {
      const department = getOrganizationDepartment(value);
      if (department) return department;
    }
    return "";
  }

  const VENUES_GROUPED = VENUE_GROUPS;

  const VENUES_FLAT_MAP = {};
  VENUES_GROUPED.forEach((group) => {
    group.venues.forEach((v) => {
      VENUES_FLAT_MAP[v.name] = { maxCapacity: v.maxCapacity, type: v.type };
    });
  });

  function selectedVenueCapacityLimit(selectedVenues, venueRecords, fallbackCapacity) {
    if (selectedVenues.includes("Others | Outside PUP")) return null;
    const multiVenueLimit = Number(window.createEventMultiVenue?.getCapacityLimit?.());
    if (selectedVenues.length && Number.isFinite(multiVenueLimit) && multiVenueLimit > 0) {
      return multiVenueLimit;
    }
    const limits = venueRecords
      .map((record) => Number(record.maxCapacity))
      .filter((limit) => Number.isFinite(limit) && limit > 0);
    if (limits.length) return limits.reduce((total, limit) => total + limit, 0);
    const fallbackLimit = Number(fallbackCapacity);
    return Number.isFinite(fallbackLimit) && fallbackLimit > 0 ? fallbackLimit : null;
  }

  function getCapacityValidationMessage(value, capacity) {
    if (!String(value || "").trim() || (Number.isFinite(capacity) && capacity < 1)) {
      return "Capacity must be at least 1.";
    }
    return Number.isInteger(capacity) ? "" : "Capacity must be a whole number.";
  }

  function getCapacityValidationError(value, maxVenueLimit, selectedVenues = []) {
    if (selectedVenues.includes("Others | Outside PUP")) return "";
    const capacityValue = String(value || "").trim();
    const capacity = capacityValue ? Number(capacityValue) : NaN;
    const validationMessage = getCapacityValidationMessage(capacityValue, capacity);
    if (validationMessage) return validationMessage;
    if (Number.isFinite(maxVenueLimit) && maxVenueLimit > 0 && capacity > maxVenueLimit) {
      return `Capacity cannot exceed venue maximum of ${maxVenueLimit}.`;
    }
    return "";
  }

  function getSelectedVenues() {
    const multiVenueSelection = window.createEventMultiVenue?.getSelectedVenues?.();
    if (Array.isArray(multiVenueSelection) && multiVenueSelection.length) {
      state.selectedVenues = [...multiVenueSelection];
      return [...multiVenueSelection];
    }
    const select = document.getElementById("venue");
    if (!select) return state.selectedVenues ? [...state.selectedVenues] : [];
    const selected = [...select.selectedOptions].map((option) => option.value).filter(Boolean);
    if (selected.length) {
      state.selectedVenues = selected;
      return selected;
    }
    return state.selectedVenues ? [...state.selectedVenues] : [];
  }

  function getInsideRoomNumbers() {
    const liveRooms = window.createEventMultiVenue?.getRoomNumbers?.();
    const rooms = [
      ...(Array.isArray(liveRooms) ? liveRooms : []),
      ...(Array.isArray(state.roomNumbers) ? state.roomNumbers : []),
    ];
    return [...new Set(rooms.map((room) => String(room).trim()).filter((room) => /^\d{1,3}$/.test(room)))];
  }

  const manilaDateInfo = getManilaDateInfo();

  // 4. State Management
  const state = {
    mode: "existing",
    activeWizardStep: 1,
    searchQuery: "",
    isCopied: false,
    copiedFrom: null,
    isReusingEvent: false,
    editingEventId: null,
    draftId: null,
    firestoreDraftId: null,
    clientRequestId: null,
    recurrence: null,
    dirty: false,
    selectedCategories: [],
    facultyInCharge: null,
    participatingFaculty: [],
    participantDocs: [],
    adminDocuments: [],
    conflict: null,
    highlightedFields: new Set(),
    categoryDropdownOpen: false,
    selectedVenues: [],
    roomNumbers: [],
    participatingDates: new Set(),
    deadlineManuallyEdited: false,
    targetAudience: "Open to All",
    targetDepartments: [],
    targetOrganizations: [],
    targetYearLevels: [],
    targetSections: [],
    attendanceRequirement: "optional",
    attendanceHighlyEncouraged: false,
    attendanceTargetYearLevels: [],
    highlyEncouragedYearLevels: [],
    isCollaboration: false,
    partnerOrganizations: [],
    collaborationNotes: "",
    externalGuests: [],
    outsideGuests: false,
    addAsFavorite: false,
    favoriteTemplateFingerprint: "",
    activeConfirm: null,
    isActionBusy: false,
    submissionEventId: null,
    reuseLoading: false,
    reuseError: null,
    hapSelectionTouched: false,
    selectedApprovers: systemApprovalStages
      .filter((stage) => reserveAutoApprovalEnabled || !isSirAbelidaApprovalStage(stage))
      .map((stage) => stage.id),
  };
  let proposalDocumentUploader = null;
  let participantDocumentUploader = null;

  window.addEventListener("storage", (event) => {
    if (event.key !== RESERVE_AUTO_APPROVAL_STORAGE_KEY) return;
    const wasEnabled = reserveAutoApprovalEnabled;
    reserveAutoApprovalEnabled = readReserveAutoApprovalPreference();
    if (wasEnabled === reserveAutoApprovalEnabled) return;

    const administrativeStage = getFormApprovalStageOptions().find(isSirAbelidaApprovalStage);
    if (
      !reserveAutoApprovalEnabled &&
      administrativeStage
    ) {
      state.selectedApprovers = state.selectedApprovers.filter(
        (stageId) => String(stageId) !== String(administrativeStage.id),
      );
    }
    renderApprovers();
  });

  function getCurrentApprovalOrganizationCode(explicitCode = "") {
    if (explicitCode) {
      const raw = String(explicitCode).trim().toUpperCase();
      const normalized = raw.replace(/[^A-Z0-9]/g, "");
      if (getCanonicalOrganizationCode(raw) === "CSC") return "CSC";
      if (normalized === "PIIE" || normalized === "PIEE" ||
          normalized.includes("PHILIPPINEINSTITUTEOFINDUSTRIALENGINEERS")) return "PIIE";
      return raw;
    }
    const profile = isOrganizerPage ? organizerProfile : teacherProfile;
    const raw = String(
      profile.organizationCode ||
      profile.orgCode ||
      profile.organization ||
      profile.organizationName ||
      profile.orgName ||
      (isOrganizerPage ? organizerOrganizationIdentifier : ""),
    ).trim().toUpperCase();
    const normalized = raw.replace(/[^A-Z0-9]/g, "");
    if (getCanonicalOrganizationCode(raw) === "CSC") return "CSC";
    if (normalized === "PIIE" || normalized === "PIEE" ||
        normalized.includes("PHILIPPINEINSTITUTEOFINDUSTRIALENGINEERS")) return "PIIE";
    return raw;
  }

  function getCoreApprovalRole(stage) {
    const identities = [
      stage.id,
      stage.key,
      stage.name,
      stage.label,
      stage.reviewer,
      stage.reviewerName,
      ...(Array.isArray(stage.aliases) ? stage.aliases : []),
    ].map((value) => String(value || "").trim().toLowerCase().replace(/[^a-z0-9]/g, ""));

    if (identities.some((value) =>
      ["orgadv", "orgadviser", "orgadvisor", "organizationadviser", "organizationadvisor"]
        .some((alias) => value.includes(alias)),
    )) {
      return "org_adv";
    }
    if (identities.some((value) =>
      value === "hap" ||
      value.includes("headofacademicprograms") ||
      value.includes("qaccoordinator"),
    )) {
      return "hap";
    }
    return "";
  }

  function applyApprovalStagesForOrganization(code) {
    const resolved = resolveApprovalStages(approvalSettingsSnapshot, code);
    const selected = new Set((state.selectedApprovers || []).map(String));
    const normalizedOrganizationCode = String(code || "")
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, "");
    const isCscOrganization = getCanonicalOrganizationCode(code) === "CSC" ||
      normalizedOrganizationCode === "CSC" ||
      normalizedOrganizationCode === "EO013CSC";
    systemApprovalStages = normalizeApprovalStages(resolved.stages).map((stage) => {
      if (isCscOrganization) {
        return stage;
      }
      const role = getCoreApprovalRole(stage);
      if (role === "org_adv") {
        return { ...stage, required: true, notApplicable: false };
      }
      if (role === "hap") {
        return { ...stage, required: false, notApplicable: false };
      }
      return stage;
    });
    systemApprovalStagesSource = resolved.source;
    const shouldDefaultHap = !isCscOrganization &&
      !state.isCopied &&
      !state.isReusingEvent &&
      !state.draftId &&
      !state.editingEventId &&
      !state.hapSelectionTouched;
    state.selectedApprovers = systemApprovalStages
      .filter((stage) => !stage.notApplicable &&
        (isFormApprovalStageRequired(stage) ||
          selected.has(stage.id) ||
          selected.has(stage.name) ||
          (shouldDefaultHap && getCoreApprovalRole(stage) === "hap")))
      .map((stage) => stage.id);
    renderApprovers();
  }

  applyApprovalStagesForOrganization(getCurrentApprovalOrganizationCode());

  const autoPartnerTargetDepartments = new Set();
  let previousOrganizationOnlyTargetOrganizations = null;
  let previousOrganizationOnlyPartnerOrganizations = null;
  function getPartnerOrganizationDepartment(organization) {
    const values = typeof organization === "string"
      ? [organization]
      : [
          organization?.id,
          organization?.code,
          organization?.organizationCode,
          organization?.orgCode,
          organization?.name,
          organization?.subtitle,
        ];
    for (const value of values) {
      const department = getOrganizationDepartment(value);
      if (department) return department;
    }
    return "";
  }
  function getAssociatedOrganizationDepartments() {
    return new Set([
      getOrganizingDepartment(),
      ...state.partnerOrganizations.map(getPartnerOrganizationDepartment),
    ].filter(Boolean));
  }
  function getSelectedTargetDepartments() {
    return [...new Set(
      [...document.querySelectorAll(".ce-target-department:checked")]
        .map((input) => String(input.value || "").trim())
        .filter(Boolean),
    )];
  }
  function getSelectedTargetOrganizations() {
    return [...new Set([...document.querySelectorAll(".ce-target-organization:checked")]
      .map((input) => String(input.value || "").trim())
      .map(getCanonicalOrganizationCode)
      .filter(Boolean))];
  }
  function syncPartnerTargetDepartments() {
    const associatedDepartments = getAssociatedOrganizationDepartments();
    const partnerDepartments = new Set(
      state.partnerOrganizations.map(getPartnerOrganizationDepartment).filter(Boolean),
    );
    const primaryDepartment = getOrganizingDepartment();
    const inputs = [...document.querySelectorAll(".ce-target-department")];
    const organizationMembersOnly =
      normalizeTargetAudience(document.getElementById("targetAudience")?.value) ===
      "Organization Members Only";
    inputs.forEach((input) => {
      if (organizationMembersOnly) {
        input.checked = associatedDepartments.has(input.value);
        input.disabled = true;
        return;
      }
      input.disabled = false;
      if (associatedDepartments.has(input.value)) {
        if (partnerDepartments.has(input.value) && input.value !== primaryDepartment) {
          autoPartnerTargetDepartments.add(input.value);
        }
        input.checked = true;
      } else if (autoPartnerTargetDepartments.has(input.value)) {
        input.checked = false;
        autoPartnerTargetDepartments.delete(input.value);
      }
    });

    const audience = normalizeTargetAudience(document.getElementById("targetAudience")?.value);
    state.targetDepartments = audience === "Open to All"
      ? []
      : getSelectedTargetDepartments();
  }

  Object.defineProperty(state, "participantFiles", {
    get() { return this.participantDocs; },
    set(val) { this.participantDocs = Array.isArray(val) ? val : []; }
  });
  // 5. Safe Utilities
  function readJSON(key, fallback) {
    try {
      const val = localStorage.getItem(key);
      return val ? JSON.parse(val) : fallback;
    } catch {
      return fallback;
    }
  }

  function writeJSON(key, data) {
    try {
      localStorage.setItem(key, JSON.stringify(data));
      return true;
    } catch {
      return false;
    }
  }

  function escapeHTML(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  // 6. Toast Notification Helper
  function showToast(message) {
    const existing = document.querySelector(".ce-toast");
    if (existing) existing.remove();

    const toast = document.createElement("div");
    toast.className = "ce-toast is-visible";
    toast.setAttribute("role", "status");
    toast.innerHTML = `<span class="ce-toast-message"></span><button type="button" class="ce-toast-close" aria-label="Dismiss notification">×</button>`;
    toast.querySelector(".ce-toast-message").textContent = message;
    toast.querySelector(".ce-toast-close").addEventListener("click", () => {
      clearTimeout(toast._removeTimer);
      toast.classList.remove("is-visible");
      setTimeout(() => toast.remove(), 250);
    });
    document.body.appendChild(toast);

    toast._removeTimer = setTimeout(() => {
      toast.classList.remove("is-visible");
      setTimeout(() => toast.remove(), 250);
    }, 8000);
  }

  function setRequestBusy(button, busy, idleLabel) {
    if (!button) return;
    button.disabled = busy;
    button.setAttribute("aria-busy", String(busy));
    button.textContent = busy ? "Saving…" : idleLabel;
  }

  function showServerFieldErrors(error) {
    const fields = error?.details?.fields;
    if (!Array.isArray(fields) || fields.length === 0) return false;
    let firstControl = null;
    fields.forEach(({ field, message }) => {
      const control = document.getElementById(field) ||
        document.querySelector(`[name="${CSS.escape(field)}"]`);
      const wrapper = control?.closest(".ce-field") || document.getElementById(`wrap-${field}`);
      if (!wrapper) return;
      let errorNode = wrapper.querySelector(".ce-error");
      if (!errorNode) {
        errorNode = document.createElement("p");
        errorNode.className = "ce-error";
        wrapper.appendChild(errorNode);
      }
      errorNode.textContent = String(message || "Please check this field.");
      errorNode.hidden = false;
      wrapper.classList.add("has-error");
      control?.setAttribute("aria-invalid", "true");
      if (!firstControl) firstControl = control;
    });
    firstControl?.focus();
    return true;
  }

  function getFriendlyFunctionError(error, fallback) {
    const code = String(error?.code || "")
      .replace(/^functions\//i, "")
      .toLowerCase();
    const message = safeUserFacingErrorMessage(String(error?.message || "")
      .replace(/^FirebaseError:\s*/i, "")
      .replace(/^functions\/[a-z-]+:\s*/i, "")
      .trim());
    const genericError = /^(internal|unknown|unauthenticated|permission-denied|invalid-argument)$/i;
    if (!["internal", "unknown", "unauthenticated", "permission-denied", "invalid-argument"].includes(code) &&
      message && !genericError.test(message)) {
      return message;
    }
    return fallback;
  }

  function safeUserFacingErrorMessage(value) {
    return String(value || "")
      .replace(/Firebase(?:\s*Storage|\s*Error)?/gi, "service")
      .replace(/Firestore/gi, "event service");
  }

  // 7. Load Past Events for Current User
  function loadCurrentUserEvents() {
    const accountProfile = verifiedOrganizerAccountProfile || {};
    const authUser = auth?.currentUser || {};
    const ownerIdentifiers = new Set(
      (isOrganizerPage
        ? [
            currentAuthUid,
            authUser.email,
            authUser.displayName,
            organizerId,
            organizerProfile.uid,
            organizerProfile.id,
            organizerProfile.userId,
            organizerProfile.organizerId,
            organizerProfile.email,
            organizerProfile.name,
            organizerProfile.fullName,
            accountProfile.uid,
            accountProfile.id,
            accountProfile.userId,
            accountProfile.organizerId,
            accountProfile.email,
            accountProfile.name,
            accountProfile.fullName,
            accountProfile.displayName,
          ]
        : [
            userIdentifier,
            currentAuthUid,
            organizerProfile.uid,
            organizerProfile.id,
            organizerProfile.userId,
            organizerProfile.organizerId,
            organizerProfile.email,
            organizerProfile.username,
          ])
        .filter(Boolean)
        .map((value) => String(value).trim().toLowerCase()),
    );
    const currentOrganizationCode = getCanonicalOrganizationCode(
      isOrganizerPage
        ? organizerOrganizationIdentifier
        : organizerOrganizationIdentifier || organizerOrgName,
    );
    const currentOrganizationKeys = getOrganizationMatchKeys(
      isOrganizerPage ? organizerOrganizationIdentifier : organizerOrganizationIdentifier || organizerOrgName,
    );
    return sharedEventRecords.filter((ev) => {
      if (!ev) return false;
      if (isOrganizerPage) {
        const eventOrganizationKeys = [
          ev.organizer,
          ev.organizerName,
          ev.organizationCode,
          ev.organizerOrganization,
          ev.orgCode,
          ev.orgId,
          ev.organization,
          ev.organizationName,
          ev.organizerOrg,
        ]
          .flatMap((value) => [...getOrganizationMatchKeys(value)]);
        const orgCodeMatch = Boolean(
          currentOrganizationCode &&
          (eventOrganizationKeys.includes(currentOrganizationCode) ||
            [...currentOrganizationKeys].some((key) => eventOrganizationKeys.includes(key))),
        );
        const idMatch = [
          ev.organizerUid,
          ev.organizerId,
          ev.createdBy,
          ev.createdByUid,
          ev.authorId,
          ev.uid,
          ev.createdByEmail,
          ev.creatorEmail,
          ev.organizerEmail,
          ev.createdByName,
          ev.creatorName,
          ev.organizerName,
        ].some((owner) =>
          owner !== null &&
          owner !== undefined &&
          ownerIdentifiers.has(String(owner).trim().toLowerCase()),
        );
        return orgCodeMatch || idMatch;
      } else {
        const creatorMatch = Boolean(userIdentifier && String(ev.createdBy || ev.teacherId || "").toLowerCase() === userIdentifier.toLowerCase());
        const facultyMatch = Array.isArray(ev.participatingFaculty) && ev.participatingFaculty.some((f) =>
          Boolean(teacherName && String(f.id || f.name || "").toLowerCase().includes(teacherName.toLowerCase())) ||
          Boolean(userIdentifier && String(f.id || "").toLowerCase() === userIdentifier.toLowerCase())
        );
        const nameMatch = Boolean(teacherName && String(ev.organizer || ev.organizerName || "").toLowerCase().includes(teacherName.toLowerCase()));
        return creatorMatch || facultyMatch || nameMatch;
      }
    });
  }

  // 8. Load Faculty Pool from Database (Firestore adminUser / users & RTDB)
  let dbFacultyPool = [];
  let isFacultyDbInitialized = false;
  let facultyLoadState = "loading";
  let facultyLoadError = "";

  function normalizeFacultySearchText(value) {
    return String(value || "")
      .normalize("NFD")
      .replace(/\p{Diacritic}/gu, "")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
  }

  function isEligibleFaculty(data) {
    const status = String(data.status || data.accountStatus || "").toLowerCase();
    return data.active !== false &&
      data.isActive !== false &&
    data.eligible !== false &&
    data.isEligible !== false &&
      data.enabled !== false &&
      data.isEnabled !== false &&
      data.disabled !== true &&
      data.isDisabled !== true &&
      !["inactive", "disabled", "suspended"].includes(status);
  }

  function hasTeacherRole(data) {
    const roles = [
      data.role,
      data.userRole,
      ...(Array.isArray(data.roles) ? data.roles : []),
    ].map((role) => String(role || "").toLowerCase());
    return roles.some((role) =>
      role.includes("teach") ||
      role.includes("facult") ||
      role.includes("prof") ||
      role.includes("instructor") ||
      role.includes("adviser"),
    );
  }

  function notifyFacultyPoolUpdated() {
    updateAllReadinessChecks();
    const input = document.getElementById("facultyInChargeSearchInput");
    if (input) input.dispatchEvent(new Event("faculty-pool-updated"));
  }

  function loadFacultyPool() {
    if (!isFacultyDbInitialized) {
      initFacultyDatabaseListener();
    }

    return Array.isArray(dbFacultyPool)
      ? dbFacultyPool.filter((faculty) => faculty && faculty.id && faculty.name)
      : [];
  }

  function initFacultyDatabaseListener() {
    if (isFacultyDbInitialized) return;
    isFacultyDbInitialized = true;

    if (isFirebaseConfigured && db) {
      try {
        onSnapshot(collection(db, "adminUser"), (snapshot) => {
          const loaded = [];
          snapshot.docs.forEach((docSnap) => {
            const data = docSnap.data() || {};
            if (isEligibleFaculty(data) && hasTeacherRole(data)) {
              const fullName = [data.firstName, data.middleName, data.lastName].filter(Boolean).join(" ");
              const name = data.fullName || fullName || data.name || data.displayName;
              if (name && typeof name === "string" && name.trim()) {
                const cleanName = name.trim();
                loaded.push({
                  id: docSnap.id,
                  name: cleanName,
                  searchableName: fullName,
                  email: data.email || `${cleanName.toLowerCase().replace(/\s+/g, ".")}@pup.edu.ph`,
                  department: data.department || "",
                  facultyId: data.facultyId || data.employeeId || data.accountNumber || data.idNumber || "",
                });
              }
            }
          });

          const currentDocumentIds = new Set(snapshot.docs.map((docSnap) => docSnap.id));
          const mergedMap = new Map(
            dbFacultyPool
              .filter((faculty) => !currentDocumentIds.has(faculty.id))
              .map((faculty) => [faculty.name.toLowerCase(), faculty]),
          );
          loaded.forEach((faculty) => mergedMap.set(faculty.name.toLowerCase(), faculty));
          dbFacultyPool = Array.from(mergedMap.values());
          facultyLoadState = "ready";
          facultyLoadError = "";
          notifyFacultyPoolUpdated();
        }, (err) => {
          console.warn("[CreateEvent] adminUser listener failed, trying getDocs fallback:", err);
          fetchDatabaseFacultyOnce();
        });
      } catch (err) {
        console.warn("[CreateEvent] Failed to listen to adminUser:", err);
        facultyLoadState = "loading";
        fetchDatabaseFacultyOnce();
      }

      try {
        onSnapshot(doc(db, "system_settings", "global_config"), (docSnap) => {
          if (docSnap.exists()) {
            const data = docSnap.data() || {};
            approvalSettingsSnapshot = data;
            if (Array.isArray(data.approvalStages) && data.approvalStages.length > 0) {
              try {
                localStorage.setItem("recovibe_approval_stages", JSON.stringify(data.approvalStages));
              } catch {}
            }
            if (!state.editingEventId) {
              applyApprovalStagesForOrganization(getCurrentApprovalOrganizationCode());
            }

            if (Array.isArray(data.organizations) && data.organizations.length > 0) {
              configuredOrganizationRecords = data.organizations;
              partnerOrgsPool = normalizePartnerOrganizations(data.organizations);
              try {
                localStorage.setItem("recovibe_organizations", JSON.stringify(data.organizations));
              } catch {}
              renderPartnerOrgSelectOptions();
              syncOrganizerTargetOrganization();
            }

            if (data.mainOrganization) {
              try {
                localStorage.setItem("recovibe_main_org", data.mainOrganization);
              } catch {}
              const hint = document.getElementById("targetAudienceHint");
              if (hint) {
                hint.textContent = `Organization members only refers to members of ${data.mainOrganization}.`;
              }
            }
          }
        });
      } catch (err) {
        console.warn("[CreateEvent] Failed to listen to system_settings/global_config:", err);
      }

  function renderPartnerOrgSelectOptions() {
    const select = document.getElementById("partnerOrgSelect");
    if (!select) return;
    const currentVal = select.value;
    select.innerHTML = `
      <option value="" disabled ${!currentVal ? "selected" : ""}>Select organization...</option>
      ${partnerOrgsPool.map(org => `<option value="${escapeHTML(org.id)}">${escapeHTML(org.name)} - ${escapeHTML(org.subtitle)}</option>`).join("")}
    `;
    if (currentVal && partnerOrgsPool.some(o => o.id === currentVal)) {
      select.value = currentVal;
    }
  }

      fetchDatabaseFacultyOnce();
    } else {
      facultyLoadState = "error";
      facultyLoadError = "Faculty list is unavailable because the database is not configured.";
    }
  }

  async function fetchDatabaseFacultyOnce() {
    if (!isFirebaseConfigured || !db) {
      facultyLoadState = "error";
      facultyLoadError = "Faculty list is unavailable because the database is not configured.";
      notifyFacultyPoolUpdated();
      return;
    }
    try {
      const usersSnap = await getDocs(collection(db, "users"));
      usersSnap.forEach((docSnap) => {
        const data = docSnap.data() || {};
        if (isEligibleFaculty(data) && hasTeacherRole(data)) {
          const fullName = [data.firstName, data.middleName, data.lastName].filter(Boolean).join(" ");
          const name = data.fullName || fullName || data.name || data.displayName;
          if (name && typeof name === "string" && name.trim()) {
            const cleanName = name.trim();
            const exists = dbFacultyPool.some((f) => f.name.toLowerCase() === cleanName.toLowerCase());
            if (!exists) {
              dbFacultyPool.push({
                id: docSnap.id,
                name: cleanName,
                searchableName: fullName,
                email: data.email || `${cleanName.toLowerCase().replace(/\s+/g, ".")}@pup.edu.ph`,
                department: data.department || "",
                facultyId: data.facultyId || data.employeeId || data.accountNumber || data.idNumber || "",
              });
            }
          }
        }
      });
      facultyLoadState = "ready";
      facultyLoadError = "";
      notifyFacultyPoolUpdated();
    } catch (error) {
      console.error("[CreateEvent] Could not load faculty accounts:", error);
      facultyLoadState = dbFacultyPool.length ? "ready" : "error";
      facultyLoadError = dbFacultyPool.length ? "" : "Faculty list could not be loaded. Please try again.";
      notifyFacultyPoolUpdated();
    }
  }

  // 9. Render Unauthorized Message
  function renderUnauthorized(heading, message) {
    root.hidden = false;
    root.innerHTML = `
      <div class="ce-unauthorized-wrap">
        <div class="ce-unauthorized-card">
          <div class="ce-unauthorized-icon">
            <svg width="44" height="44" viewBox="0 0 24 24" fill="none" stroke="#701219" stroke-width="2">
              <circle cx="12" cy="12" r="10"></circle>
              <line x1="4.93" y1="4.93" x2="19.07" y2="19.07"></line>
            </svg>
          </div>
          <h2 class="ce-unauthorized-title">${escapeHTML(heading)}</h2>
          <p class="ce-unauthorized-text">${escapeHTML(message)}</p>
          <div class="ce-unauthorized-actions">
            <a href="javascript:history.back()" class="ce-btn-primary">Return to Previous Page</a>
          </div>
        </div>
      </div>
    `;
    signalCreateEventPageReady();
  }

  // 10. Main Rendering Controller
  function render() {
    const isEditMode = Boolean(state.editingEventId);
    const manilaInfo = getManilaDateInfo();

    root.innerHTML = `
      <div class="ce-container">
        <!-- Top Section: Mode Switch Segmented Toggle -->
        ${!isEditMode ? `
          <header class="ce-header">
            <div class="ce-mode-toggle" role="radiogroup" aria-label="Event Creation Mode">
              <button type="button"
                      class="ce-mode-btn ${state.mode === "existing" ? "is-active" : ""}"
                      data-mode="existing"
                      role="radio"
                      aria-checked="${state.mode === "existing"}">
                Create Existing Event
              </button>
              <button type="button"
                      class="ce-mode-btn ${state.mode === "new" ? "is-active" : ""}"
                      data-mode="new"
                      role="radio"
                      aria-checked="${state.mode === "new"}">
                Create New Event
              </button>
            </div>
          </header>
        ` : ""}

        <!-- Main Body: Existing View OR Form with Side Panel -->
        ${state.mode === "existing" && !isEditMode
          ? renderExistingEventsView()
          : renderCreateFormView(manilaInfo)}
      </div>
    `;

    setupEventHandlers();
    updateDescCounter();
    updateRationaleCounter();
    checkVenueCapacityHint();
    updateAllReadinessChecks();
    updateLivePreview();
  }

  // 11. "Create Existing Event" View & Favorites/Recently Logic
  function attachReuseLibraryListener(uid) {
    if (activeReuseListenerRef) {
      try { off(activeReuseListenerRef); } catch (e) {}
    }
    sharedReuseLibraryLoaded = false;
    sharedReuseLibraryError = null;
    reuseLibrary = {};
    updateExistingLibraryLoadState();
    if (!rtdb || !isFirebaseConfigured || !uid) {
      sharedReuseLibraryLoaded = true;
      sharedReuseLibraryError = new Error("Shared event preferences are unavailable.");
      updateExistingLibraryLoadState();
      return;
    }

    startSharedLibraryLoadTimeout();
    activeReuseListenerRef = ref(rtdb, `reuseLibrary/${uid}`);
    onValue(
      activeReuseListenerRef,
      (snapshot) => {
        const val = snapshot.val();
        if (val && typeof val === "object") {
          reuseLibrary = val;
        } else {
          reuseLibrary = {};
        }
        sharedReuseLibraryLoaded = true;
        sharedReuseLibraryError = null;
        updateExistingLibraryLoadState();
      },
      (err) => {
        console.warn("Could not load reuseLibrary from RTDB:", err);
        reuseLibrary = {};
        sharedReuseLibraryLoaded = true;
        sharedReuseLibraryError = err;
        updateExistingLibraryLoadState();
      }
    );
  }

  function attachSharedEventRecordsListener(userUid) {
    if (activeEventRecordsUnsubscribe) {
      activeEventRecordsUnsubscribe();
      activeEventRecordsUnsubscribe = null;
    }
    sharedEventRecords = [];
    sharedEventRecordsLoaded = false;
    sharedEventRecordsError = null;
    updateExistingLibraryLoadState();
    if (!db || !isFirebaseConfigured) {
      sharedEventRecordsLoaded = true;
      sharedEventRecordsError = new Error("Shared event records are unavailable.");
      updateExistingLibraryLoadState();
      return;
    }

    startSharedLibraryLoadTimeout();
    try {
      const eventQueries = [
        where("organizerUid", "==", userUid),
        where("organizerId", "==", userUid),
        where("createdBy", "==", userUid),
      ];
      const organizerProfile = verifiedOrganizerAccountProfile;
      const profileOrganizationCode = String(
        organizerProfile?.organizationCode || organizerProfile?.orgCode || "",
      ).trim();
      const organizationCode = isOrganizerPage &&
        profileOrganizationCode === getCanonicalOrganizationCode(profileOrganizationCode)
        ? profileOrganizationCode
        : "";
      if (organizationCode) {
        eventQueries.push(where("organizationCode", "==", organizationCode));
      }
      activeEventRecordsUnsubscribe = onSnapshot(
        query(collection(db, "events"), or(...eventQueries)),
        { includeMetadataChanges: true },
        (snapshot) => {
          if (snapshot.metadata.fromCache) return;
          sharedEventRecords = snapshot.docs.map((eventDocument) => ({
            ...eventDocument.data(),
            id: eventDocument.id,
            eventId: eventDocument.id,
          }));
          sharedEventRecordsLoaded = true;
          sharedEventRecordsError = null;
          updateExistingLibraryLoadState();
        },
        (err) => {
          console.error("Could not load shared event records:", err);
          sharedEventRecords = [];
          sharedEventRecordsLoaded = true;
          sharedEventRecordsError = err;
          updateExistingLibraryLoadState();
        }
      );
    } catch (err) {
      console.error("Could not subscribe to shared event records:", err);
      sharedEventRecords = [];
      sharedEventRecordsLoaded = true;
      sharedEventRecordsError = err;
      updateExistingLibraryLoadState();
    }
  }

  // Keep in sync with the other role's page.
  authReady.then(() => onAuthStateChanged(auth, async (user) => {
    if (!user) {
      // If neither Firebase Auth nor local organizer session exists, redirect to login
      if (!organizerId && !organizerProfile?.email) {
        location.replace(isOrganizerPage ? "EventOrganizerLogin.html" : "../UserTeacher/TeacherLogin.html");
      } else {
        sharedEventRecordsLoaded = true;
        sharedReuseLibraryLoaded = true;
        sharedEventRecordsError = new Error("Sign in to load shared event records.");
        sharedReuseLibraryError = new Error("Sign in to load shared event preferences.");
        updateExistingLibraryLoadState();
        signalCreateEventPageReady();
      }
      return;
    }

    if (rtdb) {
      try {
        const roleSnapshot = await get(ref(rtdb, `roles/${user.uid}`));
        const userRole = roleSnapshot.val();
        // Disallow students and non-creator roles
        if (userRole === "student") {
          renderUnauthorized("Access Restricted", "This page is available only to Event Organizers and Teachers. Students cannot create events.");
          return;
        }
      } catch (error) {
        console.warn("Could not verify event creator role from RTDB:", error);
      }
    }

    if (isOrganizerPage) {
      await loadOrganizerAccountProfile(user.uid);
    }

    currentAuthUid = user.uid;
    if (isOrganizerPage && Array.isArray(ADVISER_STEP_SKIPPABLE_FOR)) {
      try {
        await loadOrganizerAccountProfile(user.uid);
      } catch (error) {
        console.warn("[CreateEvent] Could not verify the organizer's organization ID; adviser skipping is locked.", error);
      }
    }
    root.hidden = false;
    attachSharedEventRecordsListener(user.uid);
    attachReuseLibraryListener(user.uid);
    if (rtdb) await loadDraftForEditing(user.uid);
    if (isOrganizerPage) consumeReschedulePrefill();
    signalCreateEventPageReady();
  })).catch((error) => {
    console.error("Could not restore creator authentication state:", error);
    renderUnauthorized("Session Unavailable", "Please refresh the page and try again.");
  });

  function getEventTimestamp(ev) {
    if (!ev) return 0;
    const toTimestamp = (value) => {
      if (value && typeof value.toMillis === "function") return value.toMillis();
      if (value && typeof value.toDate === "function") return value.toDate().getTime();
      if (typeof value === "number") return value;
      if (!value) return 0;
      const timestamp = new Date(value).getTime();
      return Number.isNaN(timestamp) ? 0 : timestamp;
    };
    return toTimestamp(ev.createdAt) ||
      toTimestamp(ev.created_at) ||
      toTimestamp(ev.updatedAt) ||
      toTimestamp(ev.updated_at) ||
      toTimestamp(ev.date) ||
      toTimestamp(ev.dateISO) ||
      toTimestamp(ev.eventDate);
  }

  function compareEventsByCreationTime(a, b) {
    const timestampDifference = getEventTimestamp(b) - getEventTimestamp(a);
    if (timestampDifference) return timestampDifference;
    const aId = String(a.id || a.eventId || "");
    const bId = String(b.id || b.eventId || "");
    return aId < bId ? -1 : aId > bId ? 1 : 0;
  }

  function formatLastHeldDate(dateVal) {
    if (!dateVal) return "Date TBA";
    const str = String(dateVal);
    const d = new Date(str.includes("T") ? str : `${str.substring(0, 10)}T00:00:00`);
    if (isNaN(d.getTime())) return str;
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  let statusDismissTimer = null;
  function announceStatus(message, isError = false) {
    const el = document.getElementById("reuseStatusLine");
    if (el) {
      if (statusDismissTimer) {
        clearTimeout(statusDismissTimer);
        statusDismissTimer = null;
      }
      el.textContent = message;
      el.classList.toggle("is-error", isError);
      el.hidden = false;
      if (!isError) {
        statusDismissTimer = setTimeout(() => {
          if (el.textContent === message && !el.classList.contains("is-error")) {
            el.hidden = true;
          }
        }, 5000);
      }
    }
  }

  function getCategorizedPastEvents() {
    const past = loadCurrentUserEvents();
    const query = (state.searchQuery || "").trim().toLowerCase();

    const favoriteEvents = [];
    const recentEvents = [];

    past.forEach((ev) => {
      if (!ev) return;
      const id = String(ev.id || ev.eventId);
      const mark = reuseLibrary[id] || {};
      const isFav = typeof mark.favorite === "boolean"
        ? mark.favorite
        : ev.favorite === true;
      const isHidden = mark.hidden === true;

      if (isFav) {
        favoriteEvents.push(ev);
      } else if (!isHidden || undoTimeouts.has(id)) {
        recentEvents.push(ev);
      }
    });

    favoriteEvents.sort(compareEventsByCreationTime);
    recentEvents.sort(compareEventsByCreationTime);

    const filterFn = (ev) => {
      if (!query) return true;
      const title = (ev.title || ev.eventName || "").toLowerCase();
      const venue = (ev.venue || ev.location || "").toLowerCase();
      const cat = (ev.category || (Array.isArray(ev.categories) ? ev.categories.join(" ") : "")).toLowerCase();
      return title.includes(query) || venue.includes(query) || cat.includes(query);
    };

    return {
      allFavorites: favoriteEvents,
      allRecent: recentEvents,
      filteredFavorites: favoriteEvents.filter(filterFn),
      filteredRecent: recentEvents.filter(filterFn),
      query,
    };
  }

  function renderExistingColumnsHtml() {
    const { filteredFavorites, filteredRecent, query } = getCategorizedPastEvents();

    return `
      <div class="ce-existing-columns">
        <div class="ce-existing-col" data-col="favorites">
          <h3 class="ce-existing-col-title">Favorite Events (${filteredFavorites.length} of ${FAVORITES_LIMIT})</h3>
          <div class="ce-existing-col-list">
            ${filteredFavorites.length === 0
              ? `<div class="ce-existing-empty"><p>${query ? `No favorites match “${escapeHTML(query)}”.` : "No favorites yet. Add an event from Recently Events to keep it here."}</p></div>`
              : filteredFavorites.map((ev) => renderPastEventCard(ev, "favorite")).join("")}
          </div>
        </div>

        <div class="ce-existing-col" data-col="recent">
          <h3 class="ce-existing-col-title">Recently Events (${filteredRecent.length})</h3>
          <div class="ce-existing-col-list">
            ${filteredRecent.length === 0
              ? `<div class="ce-existing-empty"><p>${query ? `No recent events match “${escapeHTML(query)}”.` : "No recent events."}</p></div>`
              : filteredRecent.map((ev) => renderPastEventCard(ev, "recent")).join("")}
          </div>
        </div>
      </div>
    `;
  }

  function renderExistingEventsView() {
    return `
      <div class="ce-existing-view">
        <div class="ce-search-wrap">
          <input type="search"
                 id="searchPastEvents"
                 class="ce-search-input"
                 placeholder="Search past events by title, venue, or category..."
                 value="${escapeHTML(state.searchQuery || "")}"
                 aria-label="Search past events">
        </div>

        <div class="ce-status-line" id="reuseStatusLine" aria-live="polite" role="status" hidden></div>

        ${state.reuseLoading
          ? '<p role="status">Loading shared events...</p>'
          : state.reuseError
          ? `
            <div class="ce-existing-error" role="alert">
              <p>Couldn't load events</p>
              <button type="button" class="ce-btn-secondary" id="btnRetryLoadEvents">Try again</button>
            </div>
          `
          : renderExistingColumnsHtml()}
      </div>
    `;
  }

  function renderPastEventCard(ev, listType) {
    const id = String(ev.id || ev.eventId || "ev-" + Math.random());
    const title = ev.title || ev.eventName || "Untitled Event";
    const date = formatLastHeldDate(ev.date || ev.dateISO || ev.eventDate);
    const venue = normalizeVenueName(ev.venue || ev.location || "AVR1 | PUP Biñan");

    const isUndo = undoTimeouts.has(id);
    const isConfirmOpen = state.activeConfirm && state.activeConfirm.eventId === id;

    return `
      <div class="ce-existing-card" data-event-id="${escapeHTML(id)}" data-list-type="${escapeHTML(listType)}">
        <div class="ce-existing-card-body">
          <h4 class="ce-existing-title">${escapeHTML(title)}</h4>
          <div class="ce-existing-meta">
            <span>Last held ${escapeHTML(date)} · ${escapeHTML(venue)}</span>
          </div>
        </div>
        ${isUndo
          ? `
            <div class="ce-card-undo" role="status">
              <span>Removed “${escapeHTML(title)}” from Recently Events.</span>
              <button type="button" class="ce-undo-btn" data-undo-id="${escapeHTML(id)}" aria-label="Undo removing ${escapeHTML(title)}">Undo</button>
            </div>
          `
          : isConfirmOpen
          ? `
            <div class="ce-card-confirm ${state.activeConfirm.isDanger ? "is-danger" : ""}" role="alertdialog" aria-labelledby="confirm-msg-${escapeHTML(id)}">
              <p class="ce-confirm-msg" id="confirm-msg-${escapeHTML(id)}">${state.activeConfirm.message}</p>
              <div class="ce-card-confirm-actions">
                ${state.activeConfirm.buttonsHtml}
              </div>
            </div>
          `
          : listType === "favorite"
          ? `
            <div class="ce-existing-actions">
              <button type="button" class="ce-reuse-btn" data-action="reuse" data-event-id="${escapeHTML(id)}" aria-label="Reuse ${escapeHTML(title)}" ${state.isActionBusy ? "disabled" : ""}>
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67"/>
                </svg>
                Reuse
              </button>
              <button type="button" class="ce-btn-unfavorite" data-action="unfavorite" data-event-id="${escapeHTML(id)}" aria-label="Remove ${escapeHTML(title)} from favorites" ${state.isActionBusy ? "disabled" : ""}>
                Remove from favorites
              </button>
            </div>
          `
          : `
            <div class="ce-existing-actions">
              <button type="button" class="ce-reuse-btn" data-action="reuse" data-event-id="${escapeHTML(id)}" aria-label="Reuse ${escapeHTML(title)}" ${state.isActionBusy ? "disabled" : ""}>
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67"/>
                </svg>
                Reuse
              </button>
              <button type="button" class="ce-btn-favorite" data-action="favorite" data-event-id="${escapeHTML(id)}" aria-label="Add ${escapeHTML(title)} to favorites" ${state.isActionBusy ? "disabled" : ""}>
                Add to favorites
              </button>
              <button type="button" class="ce-btn-remove" data-action="remove" data-event-id="${escapeHTML(id)}" aria-label="Remove ${escapeHTML(title)}" ${state.isActionBusy ? "disabled" : ""}>
                Remove
              </button>
            </div>
          `
        }
      </div>
    `;
  }

  function closeActiveConfirmation() {
    if (activeConfirmationTriggerBtn) {
      try { activeConfirmationTriggerBtn.focus(); } catch (e) {}
      activeConfirmationTriggerBtn = null;
    }
    state.activeConfirm = null;
    refreshExistingEventsLists();
  }

  function focusFirstConfirmationButton(eventId) {
    setTimeout(() => {
      const card = root.querySelector(`.ce-existing-card[data-event-id="${eventId}"]`);
      if (card) {
        const firstBtn = card.querySelector(".ce-card-confirm-actions button, .ce-confirm-actions button");
        if (firstBtn) firstBtn.focus();
      }
    }, 10);
  }

  function handleCardActionClick(action, eventId, triggerBtn) {
    const past = loadCurrentUserEvents();
    const eventObj = past.find((x) => String(x.id || x.eventId) === String(eventId));
    if (!eventObj) return;

    // Clear previous error message if any
    const statusLine = document.getElementById("reuseStatusLine");
    if (statusLine && statusLine.classList.contains("is-error")) {
      statusLine.hidden = true;
      statusLine.textContent = "";
      statusLine.classList.remove("is-error");
    }

    activeConfirmationTriggerBtn = triggerBtn;
    const title = eventObj.title || eventObj.eventName || "this event";
    const date = formatLastHeldDate(eventObj.date || eventObj.dateISO || eventObj.eventDate);

    if (action === "reuse") {
      state.activeConfirm = {
        eventId,
        type: "reuse",
        message: `Reuse this event? Create another event like “${escapeHTML(title)}”. Its details are copied over, and you check the ones that usually change.`,
        buttonsHtml: `
          <button type="button" class="ce-btn-primary" data-confirm-action="do-reuse" data-event-id="${escapeHTML(eventId)}">Reuse event</button>
          <button type="button" class="ce-btn-secondary" data-confirm-action="cancel">Cancel</button>
        `,
        isDanger: false,
      };
      refreshExistingEventsLists();
      focusFirstConfirmationButton(eventId);
    } else if (action === "unfavorite") {
      state.activeConfirm = {
        eventId,
        type: "unfavorite",
        message: `Remove from Favorite Events? “${escapeHTML(title)}” moves back to Recently Events.`,
        buttonsHtml: `
          <button type="button" class="ce-btn-primary" data-confirm-action="do-unfavorite" data-event-id="${escapeHTML(eventId)}">Remove from favorites</button>
          <button type="button" class="ce-btn-secondary" data-confirm-action="cancel">Cancel</button>
        `,
        isDanger: false,
      };
      refreshExistingEventsLists();
      focusFirstConfirmationButton(eventId);
    } else if (action === "favorite") {
      // 1. Favorites limit validation (at most 5)
      const currentFavCount = Object.values(reuseLibrary).filter((m) => m && m.favorite === true).length;
      if (currentFavCount >= FAVORITES_LIMIT) {
        state.activeConfirm = {
          eventId,
          type: "limit-full",
          message: "Favorites are full. You can have up to 5 favorites. Remove one from Favorite Events first.",
          buttonsHtml: `
            <button type="button" class="ce-btn-primary" data-confirm-action="cancel">Got it</button>
          `,
          isDanger: false,
        };
        refreshExistingEventsLists();
        focusFirstConfirmationButton(eventId);
        return;
      }

      // 2. Duplicate favorite validation
      const targetLower = title.trim().toLowerCase();
      const duplicateFav = past.find((p) => {
        if (!p) return false;
        const pId = String(p.id || p.eventId);
        if (pId === eventId) return false;
        const isFav = reuseLibrary[pId]?.favorite === true;
        const pTitle = (p.title || p.eventName || "").trim().toLowerCase();
        return isFav && pTitle === targetLower;
      });

      if (duplicateFav) {
        const dupTitle = duplicateFav.title || duplicateFav.eventName || "existing favorite";
        const dupDate = formatLastHeldDate(duplicateFav.date || duplicateFav.dateISO || duplicateFav.eventDate);
        state.activeConfirm = {
          eventId,
          type: "duplicate",
          message: `A favorite named “${escapeHTML(dupTitle)}” already exists (last held ${escapeHTML(dupDate)}). Replace it with this one (last held ${escapeHTML(date)}), or keep both?`,
          buttonsHtml: `
            <button type="button" class="ce-btn-primary" data-confirm-action="do-replace" data-event-id="${escapeHTML(eventId)}" data-replace-id="${escapeHTML(duplicateFav.id || duplicateFav.eventId)}">Replace it</button>
            <button type="button" class="ce-btn-secondary" data-confirm-action="do-keepboth" data-event-id="${escapeHTML(eventId)}">Keep both</button>
            <button type="button" class="ce-btn-secondary" data-confirm-action="cancel">Cancel</button>
          `,
          isDanger: false,
        };
        refreshExistingEventsLists();
        focusFirstConfirmationButton(eventId);
        return;
      }

      // Standard favorite confirmation
      state.activeConfirm = {
        eventId,
        type: "favorite",
        message: `Add to Favorite Events? “${escapeHTML(title)}” moves from Recently Events to Favorite Events.`,
        buttonsHtml: `
          <button type="button" class="ce-btn-primary" data-confirm-action="do-favorite" data-event-id="${escapeHTML(eventId)}">Add to favorites</button>
          <button type="button" class="ce-btn-secondary" data-confirm-action="cancel">Cancel</button>
        `,
        isDanger: false,
      };
      refreshExistingEventsLists();
      focusFirstConfirmationButton(eventId);
    } else if (action === "remove") {
      state.activeConfirm = {
        eventId,
        type: "remove",
        message: "Remove from Recently Events? This only takes it off this list. The event and its records are not deleted. You can undo for a few seconds.",
        buttonsHtml: `
          <button type="button" class="ce-btn-danger" data-confirm-action="do-remove" data-event-id="${escapeHTML(eventId)}">Remove</button>
          <button type="button" class="ce-btn-secondary" data-confirm-action="cancel">Cancel</button>
        `,
        isDanger: true,
      };
      refreshExistingEventsLists();
      focusFirstConfirmationButton(eventId);
    }
  }

  async function executeSetFavorite({ eventId, favorite, replaceEventId, allowDuplicate, title }) {
    const uid = getEffectiveUid();
    if (isFirebaseConfigured && functions) {
      try {
        const setFavFn = httpsCallable(functions, "setFavorite");
        const callPromise = setFavFn({ eventId, favorite, replaceEventId, allowDuplicate, title });
        const timeoutPromise = new Promise((_, reject) =>
          setTimeout(() => reject(new Error("Cloud Function timeout")), 2000)
        );
        const res = await Promise.race([callPromise, timeoutPromise]);
        return res?.data;
      } catch (err) {
        // If the Cloud Function returned a domain validation error (e.g. limit or duplicate), rethrow it
        const errMsg = err.details?.message || err.message || "";
        if (
          errMsg.includes("Favorites are full") ||
          errMsg.includes("already exists") ||
          err.code === "functions/failed-precondition" ||
          err.code === "functions/already-exists"
        ) {
          attachReuseLibraryListener(uid);
          throw new Error(errMsg);
        }
        console.warn("Cloud Function setFavorite notice (offline/local fallback):", err);
      }
    }

    if (!isFirebaseConfigured || !rtdb || !uid) {
      throw new Error("Shared favorites are unavailable.");
    }

    try {
      const itemRef = ref(rtdb, `reuseLibrary/${uid}/${eventId}`);
      const updatePromise = update(itemRef, { favorite: Boolean(favorite), updatedAt: Date.now() });
      const timeoutPromise = new Promise((_, reject) =>
        setTimeout(() => reject(new Error("RTDB timeout")), 1500)
      );
      await Promise.race([updatePromise, timeoutPromise]);
      if (replaceEventId) {
        const repRef = ref(rtdb, `reuseLibrary/${uid}/${replaceEventId}`);
        await Promise.race([
          update(repRef, { favorite: false, updatedAt: Date.now() }),
          new Promise((_, reject) => setTimeout(() => reject(new Error("RTDB timeout")), 1500))
        ]);
      }
      return { success: true };
    } catch (rtdbError) {
      console.warn("Could not update shared favorites in RTDB:", rtdbError);
      attachReuseLibraryListener(uid);
      throw rtdbError;
    }
  }

  async function executeSetHidden({ eventId, hidden }) {
    const uid = getEffectiveUid();
    if (!isFirebaseConfigured || !rtdb || !uid) {
      throw new Error("Shared event preferences are unavailable.");
    }
    try {
      const itemRef = ref(rtdb, `reuseLibrary/${uid}/${eventId}`);
      const updatePromise = update(itemRef, { hidden: Boolean(hidden), updatedAt: Date.now() });
      const timeoutPromise = new Promise((_, reject) =>
        setTimeout(() => reject(new Error("RTDB timeout")), 1500)
      );
      await Promise.race([updatePromise, timeoutPromise]);
      return { success: true };
    } catch (err) {
      console.warn("Could not update hidden in RTDB:", err);
      attachReuseLibraryListener(uid);
      throw err;
    }
  }

  async function handleConfirmActionClick(btn) {
    const confirmAction = btn.dataset.confirmAction;
    const eventId = btn.dataset.eventId;

    if (confirmAction === "cancel") {
      closeActiveConfirmation();
      return;
    }

    const past = loadCurrentUserEvents();
    const eventObj = past.find((x) => String(x.id || x.eventId) === String(eventId));
    const title = eventObj ? (eventObj.title || eventObj.eventName || "Event") : "Event";

    if (confirmAction === "do-reuse") {
      closeActiveConfirmation();
      if (eventObj) {
        prefillFormFromEvent(eventObj, false, true);
      }
      return;
    }

    try {
      if (confirmAction === "do-unfavorite") {
        reuseLibrary[eventId] = {
          ...(reuseLibrary[eventId] || {}),
          favorite: false,
          updatedAt: Date.now(),
        };
        closeActiveConfirmation();
        announceStatus(`“${title}” moved back to Recently Events.`);

        (async () => {
          try {
            await executeSetFavorite({ eventId, favorite: false, title });
          } catch (err) {
            reuseLibrary[eventId] = {
              ...(reuseLibrary[eventId] || {}),
              favorite: true,
              updatedAt: Date.now(),
            };
            refreshExistingEventsLists();
            announceStatus(err.message || "Failed to update favorites.", true);
          }
        })();
      } else if (confirmAction === "do-favorite") {
        reuseLibrary[eventId] = {
          ...(reuseLibrary[eventId] || {}),
          favorite: true,
          hidden: reuseLibrary[eventId]?.hidden || false,
          updatedAt: Date.now(),
        };
        closeActiveConfirmation();
        announceStatus(`Added “${title}” to Favorite Events.`);

        (async () => {
          try {
            await executeSetFavorite({ eventId, favorite: true, title });
          } catch (err) {
            if (reuseLibrary[eventId]) {
              reuseLibrary[eventId].favorite = false;
              reuseLibrary[eventId].updatedAt = Date.now();
            }
            refreshExistingEventsLists();
            announceStatus(err.message || "Failed to add to favorites.", true);
          }
        })();
      } else if (confirmAction === "do-replace") {
        const replaceId = btn.dataset.replaceId;
        reuseLibrary[eventId] = {
          ...(reuseLibrary[eventId] || {}),
          favorite: true,
          hidden: reuseLibrary[eventId]?.hidden || false,
          updatedAt: Date.now(),
        };
        if (replaceId && reuseLibrary[replaceId]) {
          reuseLibrary[replaceId].favorite = false;
          reuseLibrary[replaceId].updatedAt = Date.now();
        }
        closeActiveConfirmation();
        announceStatus(`Added “${title}” to Favorite Events.`);

        (async () => {
          try {
            await executeSetFavorite({ eventId, favorite: true, replaceEventId: replaceId, title });
          } catch (err) {
            if (reuseLibrary[eventId]) {
              reuseLibrary[eventId].favorite = false;
            }
            if (replaceId && reuseLibrary[replaceId]) {
              reuseLibrary[replaceId].favorite = true;
            }
            refreshExistingEventsLists();
            announceStatus(err.message || "Failed to replace favorite.", true);
          }
        })();
      } else if (confirmAction === "do-keepboth") {
        reuseLibrary[eventId] = {
          ...(reuseLibrary[eventId] || {}),
          favorite: true,
          hidden: reuseLibrary[eventId]?.hidden || false,
          updatedAt: Date.now(),
        };
        closeActiveConfirmation();
        announceStatus(`Added “${title}” to Favorite Events.`);

        (async () => {
          try {
            await executeSetFavorite({ eventId, favorite: true, allowDuplicate: true, title });
          } catch (err) {
            if (reuseLibrary[eventId]) {
              reuseLibrary[eventId].favorite = false;
            }
            refreshExistingEventsLists();
            announceStatus(err.message || "Failed to add favorite.", true);
          }
        })();
      } else if (confirmAction === "do-remove") {
        reuseLibrary[eventId] = {
          ...(reuseLibrary[eventId] || {}),
          hidden: true,
          updatedAt: Date.now(),
        };
        state.activeConfirm = null;

        if (undoTimeouts.has(eventId)) {
          clearTimeout(undoTimeouts.get(eventId));
        }
        const timerHandle = setTimeout(() => {
          undoTimeouts.delete(eventId);
          refreshExistingEventsLists();
        }, 8000);
        undoTimeouts.set(eventId, timerHandle);

        refreshExistingEventsLists();
        announceStatus(`Removed “${title}” from Recently Events.`);

        (async () => {
          try {
            await executeSetHidden({ eventId, hidden: true });
          } catch (err) {
            if (undoTimeouts.has(eventId)) {
              clearTimeout(undoTimeouts.get(eventId));
              undoTimeouts.delete(eventId);
            }
            announceStatus(err.message || "Could not remove the event from Recently Events.", true);
          }
        })();
      }
    } catch (err) {
      console.error("Action error:", err);
      announceStatus(err.message || "Action failed. Please try again.", true);
    }
  }

  function handleUndoClick(eventId) {
    if (undoTimeouts.has(eventId)) {
      clearTimeout(undoTimeouts.get(eventId));
      undoTimeouts.delete(eventId);
    }
    const past = loadCurrentUserEvents();
    const eventObj = past.find((x) => String(x.id || x.eventId) === String(eventId));
    const title = eventObj ? (eventObj.title || eventObj.eventName || "Event") : "Event";

    reuseLibrary[eventId] = { ...(reuseLibrary[eventId] || {}), hidden: false, updatedAt: Date.now() };
    refreshExistingEventsLists();
    announceStatus(`Restored “${title}” to Recently Events.`);

    (async () => {
      try {
        await executeSetHidden({ eventId, hidden: false });
      } catch (err) {
        announceStatus(err.message || "Could not restore the event to Recently Events.", true);
      }
    })();
  }

  function updateConfirmationButtonsBusy(isBusy) {
    const confirmEl = root.querySelector(".ce-card-confirm");
    if (confirmEl) {
      confirmEl.querySelectorAll("button").forEach((b) => {
        b.disabled = isBusy;
      });
    }
  }

  function refreshExistingEventsLists() {
    const container = root.querySelector(".ce-existing-view");
    if (!container) return;

    const colsContainer = container.querySelector(".ce-existing-columns") || container.querySelector(".ce-existing-error");
    if (colsContainer) {
      colsContainer.outerHTML = renderExistingColumnsHtml();
      attachExistingViewCardListeners();
    }
  }

  function attachExistingViewCardListeners() {
    const container = root.querySelector(".ce-existing-view");
    if (!container) return;

    container.querySelectorAll("[data-action]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        handleCardActionClick(btn.dataset.action, btn.dataset.eventId, btn);
      });
    });

    container.querySelectorAll("[data-confirm-action]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        handleConfirmActionClick(btn);
      });
    });

    container.querySelectorAll("[data-undo-id]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        handleUndoClick(btn.dataset.undoId);
      });
    });

    const retryBtn = document.getElementById("btnRetryLoadEvents");
    if (retryBtn) {
      retryBtn.addEventListener("click", () => {
        attachReuseLibraryListener(currentAuthUid);
        attachSharedEventRecordsListener(currentAuthUid);
      });
    }
  }

  function attachExistingViewListeners() {
    const container = root.querySelector(".ce-existing-view");
    if (!container) return;

    const searchInput = document.getElementById("searchPastEvents");
    if (searchInput) {
      searchInput.addEventListener("input", () => {
        state.searchQuery = searchInput.value || "";
        refreshExistingEventsLists();
      });
    }

    attachExistingViewCardListeners();
  }

  async function handlePostSaveFavorite(eventObj) {
    if (!eventObj) return;
    const eventId = String(eventObj.id || eventObj.eventId);
    const title = eventObj.title || eventObj.eventName || "Event";

    const currentFavCount = Object.values(reuseLibrary).filter((m) => m && m.favorite === true).length;
    if (currentFavCount >= FAVORITES_LIMIT) {
      showToast("Favorites are full. You can have up to 5 favorites. Remove one from Favorite Events first.");
      return;
    }

    const past = loadCurrentUserEvents();
    const targetLower = title.trim().toLowerCase();
    const duplicateFav = past.find((p) => {
      if (!p) return false;
      const pId = String(p.id || p.eventId);
      if (pId === eventId) return false;
      const isFav = reuseLibrary[pId]?.favorite === true;
      const pTitle = (p.title || p.eventName || "").trim().toLowerCase();
      return isFav && pTitle === targetLower;
    });

    try {
      if (duplicateFav) {
        const dupTitle = duplicateFav.title || duplicateFav.eventName || "existing favorite";
        const dupDate = formatLastHeldDate(duplicateFav.date || duplicateFav.dateISO || duplicateFav.eventDate);
        return new Promise((resolve) => {
          showConfirmModal({
            title: "Duplicate Favorite Name",
            text: `A favorite named “${dupTitle}” already exists (last held ${dupDate}). Replace it with this one, or keep both?`,
            confirmText: "Replace it",
            cancelText: "Keep both",
            onConfirm: async () => {
              try {
                const repId = duplicateFav.id || duplicateFav.eventId;
                reuseLibrary[eventId] = { ...(reuseLibrary[eventId] || {}), favorite: true, hidden: false, updatedAt: Date.now() };
                if (reuseLibrary[repId]) {
                  reuseLibrary[repId].favorite = false;
                  reuseLibrary[repId].updatedAt = Date.now();
                }
                showToast(`Added “${title}” to Favorite Events.`);
                await executeSetFavorite({ eventId, favorite: true, replaceEventId: repId, title });
              } catch (e) {
                showToast(e.message || "Failed to favorite event.");
              }
              resolve();
            },
            onCancel: async () => {
              try {
                reuseLibrary[eventId] = { ...(reuseLibrary[eventId] || {}), favorite: true, hidden: false, updatedAt: Date.now() };
                showToast(`Added “${title}” to Favorite Events.`);
                await executeSetFavorite({ eventId, favorite: true, allowDuplicate: true, title });
              } catch (e) {
                showToast(e.message || "Failed to favorite event.");
              }
              resolve();
            },
          });
        });
      } else {
        reuseLibrary[eventId] = { ...(reuseLibrary[eventId] || {}), favorite: true, hidden: false, updatedAt: Date.now() };
        showToast(`Added “${title}” to Favorite Events.`);
        await executeSetFavorite({ eventId, favorite: true, title });
      }
    } catch (err) {
      console.error("handlePostSaveFavorite error:", err);
      showToast(err.message || "Could not add to favorites.");
    }
  }

  function calculateNextLogicalDate(oldDateStr) {
    if (!oldDateStr) return getManilaDateInfo().todayStr;
    const parts = oldDateStr.split("-");
    if (parts.length !== 3) return getManilaDateInfo().todayStr;

    const month = parseInt(parts[1], 10);
    const day = parseInt(parts[2], 10);

    const now = new Date();
    const currentYear = now.getFullYear();

    let candidate = new Date(currentYear, month - 1, day);
    if (candidate <= now) {
      candidate = new Date(currentYear + 1, month - 1, day);
    }

    const y = candidate.getFullYear();
    const m = String(candidate.getMonth() + 1).padStart(2, "0");
    const d = String(candidate.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }

  // 12. Create / Edit Form View (Left Form, Right Sticky Side Panel)
  function renderCreateFormView(manilaInfo) {
    const isEditMode = Boolean(state.editingEventId);
    const defaultEventDate = getDefaultEventDate(manilaInfo.todayStr);
    const initialRegStart = getManilaDateTimeString(Date.now() + 15 * 60 * 1000);
    const initialRegEnd = calculateAutoRegistrationEnd(defaultEventDate, "08:00 AM");
    const initialMaxRegEnd = calculateMaxRegistrationEnd(defaultEventDate, "08:00 AM");

    return `
      ${state.isCopied && state.copiedFrom ? `
        <div class="ce-copied-banner" role="alert">
          <div class="ce-copied-banner-content">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <circle cx="12" cy="12" r="10"></circle>
              <line x1="12" y1="8" x2="12" y2="12"></line>
              <line x1="12" y1="16" x2="12.01" y2="16"></line>
            </svg>
            <span>
              Copied from <strong>${escapeHTML(state.copiedFrom.title || "Past Event")}</strong>
              (last held ${escapeHTML(state.copiedFrom.date || "earlier")}). Review the highlighted date and time, and attach new approval documents.
            </span>
          </div>
          <button type="button" class="ce-banner-dismiss" id="btnDismissBanner" aria-label="Dismiss notice">✕</button>
        </div>
      ` : ""}

      <div class="ce-layout-grid ce-main-layout">
        <!-- Left Column: Form Cards -->
        <div class="ce-form-column ce-form-col">
          <form id="createEventMainForm" novalidate autocomplete="off">
            <section class="ce-wizard-header" aria-label="Event creation progress">
              <p class="ce-wizard-count" id="wizardStepCount">STEP 1 OF 6</p>
              <ol class="ce-wizard-steps" aria-label="Event creation steps">
                <li data-wizard-indicator="1" class="is-active" aria-current="step"><span>1</span><small>Identity</small></li>
                <li data-wizard-indicator="2"><span>2</span><small>Schedule</small></li>
                <li data-wizard-indicator="3"><span>3</span><small>Audience</small></li>
                <li data-wizard-indicator="4"><span>4</span><small>Registration</small></li>
                <li data-wizard-indicator="5"><span>5</span><small>Details</small></li>
                <li data-wizard-indicator="6"><span>6</span><small>Review</small></li>
              </ol>
            </section>
            <!-- Card 1: Event Identity -->
            <section class="ce-card" id="card-identity" data-wizard-step="1">
              <div class="ce-card-header">
                <h2 class="ce-card-title">1. Event Identity</h2>
              </div>
              <div class="ce-fields-grid">
                <div class="ce-field ce-field--full ${state.highlightedFields.has("eventName") ? "is-copied-highlight" : ""}" id="wrap-eventName">
                  <label for="eventName">Event Name <span class="ce-req">*</span></label>
                  <input type="text"
                         id="eventName"
                         name="eventName"
                         minlength="5"
                         maxlength="150"
                         placeholder="e.g. Annual IT Tech Summit 2026"
                         required
                         aria-describedby="duplicateNotice error-eventName">
                  <p id="duplicateNotice" class="ce-warning-note" role="status" aria-live="polite" hidden></p>
                  <p class="ce-error" id="error-eventName" hidden></p>
                  <small class="ce-hint">Enter a clear and recognizable event title.</small>
                </div>

                <div class="ce-field" id="wrap-eventOrganizer">
                  <label for="eventOrganizer">Event Organizer <span class="ce-readonly-tag">(Auto-filled)</span></label>
                  <input type="text"
                         id="eventOrganizer"
                         name="eventOrganizer"
                         value="${escapeHTML(organizerDisplayValue)}"
                         readonly
                         class="ce-input--readonly">
                  <small class="ce-hint">Automatically based on your Event Organizer account.</small>
                </div>

                <div class="ce-field" id="wrap-eventSource">
                <label for="eventSource">Event Source <span class="ce-readonly-tag">(Auto-filled)</span></label>
                  <input type="text"
                         id="eventSource"
                         name="eventSource"
                         value="${escapeHTML(defaultEventSource)}"
                         readonly
                         aria-readonly="true"
                         class="ce-input--readonly ce-input--auto-linked">
                  <small class="ce-hint">Automatically identified by RECOVIBE.</small>
                </div>

                <!-- Category Multi-Select Dropdown with Checkboxes (1 to 3 allowed) -->
                <div class="ce-field ce-field--full ${state.highlightedFields.has("category") ? "is-copied-highlight" : ""}" id="wrap-category">
                  <label id="catLabel">Categories <span class="ce-req">*</span> <small>(Select 1 to 3)</small></label>
                  <div class="ce-cat-dropdown" id="catDropdownContainer">
                    <button type="button"
                            class="ce-cat-button"
                            id="catDropdownBtn"
                            aria-haspopup="listbox"
                            aria-expanded="false"
                            aria-labelledby="catLabel catDropdownBtn">
                      <span id="catBtnText">Select 1 to 3 categories...</span>
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
                        <polyline points="6 9 12 15 18 9"></polyline>
                      </svg>
                    </button>
                    <div class="ce-cat-menu" id="catDropdownMenu" role="listbox" aria-multiselectable="true">
                      ${sortCategories(CATEGORIES).map((cat) => `
                        <label class="ce-cat-item">
                          <input type="checkbox"
                                 class="ce-cat-checkbox"
                                 value="${escapeHTML(cat)}"
                                 ${state.selectedCategories.includes(cat) ? "checked" : ""}>
                          <span>${escapeHTML(cat)}</span>
                        </label>
                      `).join("")}
                    </div>
                  </div>
                  <p class="ce-error" id="error-category" hidden></p>
                  <small class="ce-hint">Select 1 to 3 categories that best represent your event. These help students discover relevant activities.</small>
                </div>

                <input type="hidden" id="targetYear" name="targetYear" value="${state.isReusingEvent ? "" : "All Levels"}">
                <input type="hidden" id="addAsFavoriteState" name="favorite" value="${String(state.addAsFavorite)}">
              </div>
              <aside class="ce-step-guidance" aria-label="Why event identity matters">
                <strong>Why this matters</strong>
                <p>Your event title and categories appear in event listings and help RECOVIBE recommend the event to relevant students.</p>
              </aside>
            </section>

            <!-- Card 2: Schedule & Venue -->
            <section class="ce-card" id="card-schedule" data-wizard-step="2">
              <div class="ce-card-header">
                <h2 class="ce-card-title">2. Schedule & Venue</h2>
              </div>
              <div class="ce-field ce-field--full">
                <div class="ce-fields-grid">
                <!-- Date Start with Manila Min/Max -->
                <div class="ce-field ${state.highlightedFields.has("eventDate") ? "is-copied-highlight" : ""}" id="wrap-eventDate">
                  <label for="eventDate">Date Start <span class="ce-req">*</span></label>
                  <input type="date"
                         id="eventDate"
                         name="eventDate"
                         value="${escapeHTML(defaultEventDate)}"
                         min="${escapeHTML(manilaInfo.todayStr)}"
                         max="${escapeHTML(manilaInfo.maxDateStr)}"
                         required
                         aria-describedby="holidayNotice error-eventDate">
                  <p id="holidayNotice" class="ce-holiday-notice" role="status" aria-live="polite" hidden></p>
                  <p class="ce-error" id="error-eventDate" hidden></p>
                  <small class="ce-hint">Choose the first event day.</small>
                </div>

                <!-- Date End with Min locked to Date Start -->
                <div class="ce-field ${state.highlightedFields.has("eventDateEnd") ? "is-copied-highlight" : ""}" id="wrap-eventDateEnd">
                  <label for="eventDateEnd">Date End <span class="ce-req">*</span></label>
                  <input type="date"
                         id="eventDateEnd"
                         name="eventDateEnd"
                         value="${escapeHTML(defaultEventDate)}"
                         min="${escapeHTML(defaultEventDate || manilaInfo.todayStr)}"
                         max="${escapeHTML(manilaInfo.maxDateStr)}"
                         required
                         aria-describedby="holidayNotice error-eventDateEnd">
                  <p class="ce-error" id="error-eventDateEnd" hidden></p>
                  <small class="ce-hint">Choose the final event day.</small>
                </div>

                <div class="ce-field" id="wrap-recurrenceFrequency">
                  <label for="recurrenceFrequency">Repeat event</label>
                  <select id="recurrenceFrequency" name="recurrenceFrequency">
                    <option value="none">Does not repeat</option>
                    <option value="daily">Daily</option>
                    <option value="weekly">Weekly</option>
                    <option value="monthly">Monthly</option>
                  </select>
                  <p class="ce-error" id="error-recurrenceFrequency" hidden></p>
                  <small class="ce-hint">Recurring occurrences are posted only after the event is approved and published.</small>
                </div>

                <div class="ce-field" id="wrap-recurrenceInterval">
                  <label for="recurrenceInterval">Repeat every</label>
                  <input type="number" id="recurrenceInterval" name="recurrenceInterval" min="1" max="365" value="1" inputmode="numeric">
                  <p class="ce-error" id="error-recurrenceInterval" hidden></p>
                  <small class="ce-hint">For example, every 2 weeks.</small>
                </div>

                <div class="ce-field" id="wrap-recurrenceEndDate">
                  <label for="recurrenceEndDate">Repeat until (optional)</label>
                  <input type="date" id="recurrenceEndDate" name="recurrenceEndDate" min="${escapeHTML(defaultEventDate || manilaInfo.todayStr)}">
                  <p class="ce-error" id="error-recurrenceEndDate" hidden></p>
                  <small class="ce-hint">Inclusive; combine with an occurrence count to stop at whichever comes first.</small>
                </div>

                <div class="ce-field" id="wrap-recurrenceOccurrenceCount">
                  <label for="recurrenceOccurrenceCount">Occurrence limit (optional)</label>
                  <input type="number" id="recurrenceOccurrenceCount" name="recurrenceOccurrenceCount" min="1" max="1000" inputmode="numeric">
                  <p class="ce-error" id="error-recurrenceOccurrenceCount" hidden></p>
                  <small class="ce-hint">The count includes the first occurrence; set an end date or a count.</small>
                </div>

                <!-- Daily Schedule Dropdown -->
                <div class="ce-field" id="wrap-dailySchedule">
                  <label for="dailySchedule">Daily schedule <span class="ce-req">*</span></label>
                  <select id="dailySchedule" name="dailySchedule" required aria-describedby="error-dailySchedule">
                    <option value="Same time each day">Same time each day</option>
                    <option value="Different time by day">Different time by day</option>
                  </select>
                  <small class="ce-hint">Choose whether your event follows the same schedule or has different operating hours each day.</small>
                  <p class="ce-error" id="error-dailySchedule" hidden></p>
                </div>

                <!-- Time Start: Default 8:00 AM, allowed from 4:00 AM to before 9:00 PM -->
                <div class="ce-field ${state.highlightedFields.has("timeStart") ? "is-copied-highlight" : ""}" id="wrap-timeStart">
                  <label for="timeStart">Time Start <span class="ce-req">*</span></label>
                  <div class="ce-timepicker-wrap" id="picker-wrap-timeStart">
                    <input type="text"
                           id="timeStart"
                           name="timeStart"
                           class="ce-timepicker-input"
                           value="08:00 AM"
                           min="04:00"
                           max="21:00"
                           readonly
                           required
                           aria-describedby="error-timeStart"
                           aria-expanded="false"
                           aria-haspopup="true">
                    <button type="button" class="ce-timepicker-btn" id="btnToggle-timeStart" aria-label="Choose start time" tabindex="-1">
                      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <circle cx="12" cy="12" r="10"></circle>
                        <polyline points="12 6 12 12 16 14"></polyline>
                      </svg>
                    </button>
                    <div class="ce-timepicker-dropdown" id="dropdown-timeStart" hidden>
                      <div class="ce-timepicker-cols">
                        <div class="ce-timepicker-col" data-col="hour" aria-label="Hours"></div>
                        <div class="ce-timepicker-col" data-col="minute" aria-label="Minutes"></div>
                        <div class="ce-timepicker-col" data-col="period" aria-label="Period"></div>
                      </div>
                    </div>
                  </div>
                  <p class="ce-error" id="error-timeStart" hidden></p>
                  <small class="ce-hint">Set the start time in the campus time zone.</small>
                </div>

                <!-- Time End: Default 8:00 PM, allowed from after Time Start through 9:00 PM -->
                <div class="ce-field ${state.highlightedFields.has("timeEnd") ? "is-copied-highlight" : ""}" id="wrap-timeEnd">
                  <label for="timeEnd">Time End <span class="ce-req">*</span></label>
                  <div class="ce-timepicker-wrap" id="picker-wrap-timeEnd">
                    <input type="text"
                           id="timeEnd"
                           name="timeEnd"
                           class="ce-timepicker-input"
                           value="08:00 PM"
                           min="04:00"
                           max="21:00"
                           readonly
                           required
                           aria-describedby="error-timeEnd"
                           aria-expanded="false"
                           aria-haspopup="true">
                    <button type="button" class="ce-timepicker-btn" id="btnToggle-timeEnd" aria-label="Choose end time" tabindex="-1">
                      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <circle cx="12" cy="12" r="10"></circle>
                        <polyline points="12 6 12 16 14"></polyline>
                      </svg>
                    </button>
                    <div class="ce-timepicker-dropdown" id="dropdown-timeEnd" hidden>
                      <div class="ce-timepicker-cols">
                        <div class="ce-timepicker-col" data-col="hour" aria-label="Hours"></div>
                        <div class="ce-timepicker-col" data-col="minute" aria-label="Minutes"></div>
                        <div class="ce-timepicker-col" data-col="period" aria-label="Period"></div>
                      </div>
                    </div>
                  </div>
                  <p class="ce-error" id="error-timeEnd" hidden></p>
                  <small class="ce-hint">The end time must be later than the start time.</small>
                </div>

                <!-- Different time by day container (Photo 3) -->
                <div class="ce-field ce-field--full" id="wrap-dailyScheduleContainer" hidden>
                  <aside class="ce-step-guidance" aria-label="Date participation">
                    <strong>Date participation</strong>
                    <p>Every date is listed below. Sundays are automatically unchecked by default because events are generally not scheduled on Sundays. However, you may check a Sunday if your event will take place on that day. You may also uncheck any other date when your event will not take place. At least one date must remain included.</p>
                  </aside>
                  <div class="ce-daily-schedule-card">
                    <p class="ce-daily-hint">Set a separate start and end time for each event date.</p>
                    <div class="ce-daily-schedule-list" id="dailyScheduleList">
                      <!-- Dynamic rows for each date -->
                    </div>
                  </div>
                  <p class="ce-error" id="error-dailySchedule" hidden></p>
                </div>

                <!-- Grouped Venue Dropdown -->
                <div class="ce-field" id="wrap-venue">
                  <label for="venue">Venue <span class="ce-req">*</span></label>
                  <select id="venue" name="venue" multiple size="4" required aria-describedby="venueHint error-venue">
                    <option value="">Select venue...</option>
                    ${VENUES_GROUPED.map((grp) => `
                      <optgroup label="${escapeHTML(grp.campus)}">
                        ${grp.venues.map((v) => `
                          <option value="${escapeHTML(v.name)}" data-capacity="${v.maxCapacity ?? ""}" data-type="${v.type || ""}">
                            ${escapeHTML(v.name)}${v.maxCapacity == null ? "" : ` (Max: ${v.maxCapacity})`}
                          </option>
                        `).join("")}
                      </optgroup>
                    `).join("")}
                  </select>
                  <small class="ce-hint" id="venueHint">Select all locations where the event will take place.</small>
                  <p class="ce-error" id="error-venue" hidden></p>
                </div>

                <div class="ce-field" id="wrap-maxCapacity">
                  <label for="maxCapacity">Max Capacity <span class="ce-req">*</span></label>
                  <input type="number"
                         id="maxCapacity"
                         name="maxCapacity"
                         min="1"
                         step="1"
                         required
                         placeholder="Expected Participants"
                         aria-describedby="venueCapacityHint error-maxCapacity">
                  <small class="ce-hint" id="venueCapacityHint">Enter the maximum number of participants allowed for this event. The number must not exceed the maximum capacity of the selected venue or venues.</small>
                  <p class="ce-error" id="error-maxCapacity" hidden></p>
                </div>

                <!-- Venue Type: Read-Only & Auto-filled from Venue -->
                <div class="ce-field" id="wrap-weatherContingency">
                  <label for="weatherContingency">Venue Type <span class="ce-readonly-tag">(Auto-filled)</span></label>
                  <input type="text"
                         id="weatherContingency"
                         name="weatherContingency"
                         readonly
                         class="ce-input--readonly"
                         placeholder="Select a venue to determine venue type"
                         aria-describedby="error-weatherContingency">
                  <p class="ce-error" id="error-weatherContingency" hidden></p>
                </div>

                <!-- Outside PUP Additional Fields (Conditional) -->
                <div class="ce-field ce-field--full" id="wrap-customVenueName" hidden>
                  <label for="customVenueName">Venue Name <span class="ce-req">*</span></label>
                  <input type="text"
                         id="customVenueName"
                         name="customVenueName"
                         placeholder="e.g. Grand Ballroom, Tagaytay Country Hotel"
                         aria-describedby="error-customVenueName">
                  <p class="ce-error" id="error-customVenueName" hidden></p>
                </div>

                <div class="ce-field ce-field--full" id="wrap-customVenueAddress" hidden>
                  <label for="customVenueAddress">Exact Address <span class="ce-req">*</span></label>
                  <input type="text"
                         id="customVenueAddress"
                         name="customVenueAddress"
                         placeholder="e.g. Aguinaldo Highway, Silang Junction North, Tagaytay City, Cavite"
                         aria-describedby="roomNumberHelp error-customVenueAddress">
                  <div id="roomNumberInputWrap" hidden>
                    <p class="ce-hint" id="roomNumberHelp">Room number input: first key and second key are digits-only. Example: First key: 1, Second key: 1, Automatically displayed result: 101.</p>
                    <div id="roomNumberChips" class="ce-chips-list"></div>
                  </div>
                  <p class="ce-error" id="error-customVenueAddress" hidden></p>
                </div>

                <!-- Online / Virtual Additional Field (Conditional) -->
                <div class="ce-field ce-field--full" id="wrap-onlineMeetingLink" hidden>
                  <label for="onlineMeetingLink">Meeting Link <span class="ce-req">*</span></label>
                  <input type="text"
                         id="onlineMeetingLink"
                         name="onlineMeetingLink"
                         placeholder="e.g. https://meet.google.com/abc-defg-hij or Zoom meeting link"
                         aria-describedby="error-onlineMeetingLink">
                  <small class="ce-hint">Provide the meeting link or virtual platform URL.</small>
                  <p class="ce-error" id="error-onlineMeetingLink" hidden></p>
                </div>
                <aside class="ce-field ce-field--full ce-step-guidance" aria-label="Before continuing">
                  <strong>Before continuing</strong>
                  <p>Confirm the venue and capacity with the appropriate campus office before proceeding. Carefully review the selected event dates, including dates with different schedules, included Sundays, and dates you have unchecked. Make sure that the maximum participant capacity is appropriate for your event.</p>
                  <p>RECOVIBE checks venue availability based on your selected dates and schedules. If another event already occupies the selected venue at the same date and time, you cannot proceed until the conflict is resolved.</p>
                </aside>
              </div>
            </section>

            <!-- Card 3: Approval Chain & Attendees (Task 3) -->
            <section class="ce-card" id="card-approval-chain" data-wizard-step="3">
              <div class="ce-card-header">
                <h2 class="ce-card-title">3. Audience, Approvals & Attendees</h2>
              </div>
              <div class="ce-fields-grid">
                <!-- Target Audience -->
                <div class="ce-field ce-field--full" id="wrap-targetAudience">
                  <label for="targetAudience" class="ce-label">
                    Target audience
                    <span class="ce-req" style="color: #dc2626; display: block; margin-top: -2px;">*</span>
                  </label>
                  <small class="ce-hint">Choose the audience that should be able to attend; additional targeting options appear when needed.</small>
                  <select id="targetAudience" name="targetAudience" class="ce-select" required aria-describedby="error-targetAudience">
                    <option value="Mixed Audience">Mixed Audience</option>
                    <option value="Organization Members Only">Organization Members Only</option>
                    <option value="Open to All" selected>Open to All (Default)</option>
                  </select>
                  <p class="ce-error" id="error-targetAudience" hidden></p>
                </div>

                <div class="ce-field ce-field--full" id="targetAudienceDetails" hidden>
                  <div class="ce-fields-grid">
                    <fieldset class="ce-field" id="wrap-targetDepartments">
                      <legend>Target Organization</legend>
                      <div class="ce-audience-options">
                        ${getTargetOrganizationOptions().map((organization) => `
                          <label><input type="checkbox" class="ce-target-organization" value="${escapeHTML(organization)}" ${state.targetOrganizations.some((selected) => getCanonicalOrganizationCode(selected) === organization) ? "checked" : ""}> ${escapeHTML(organization)}</label>
                        `).join("")}
                      </div>
                      <small class="ce-hint">Select the organization or organizations eligible to attend.</small>
                      <p class="ce-error" id="error-targetDepartments" hidden></p>
                    </fieldset>
                    <fieldset class="ce-field" id="wrap-targetYearLevels">
                      <legend>Target Year Level</legend>
                      <div class="ce-audience-options">
                        <label><input type="checkbox" id="targetAllYears" value="all" ${state.targetYearLevels.length === 0 ? "checked" : ""}> All Year Level</label>
                        ${TARGET_YEARS.map((year) => `
                          <label><input type="checkbox" class="ce-target-year" value="${escapeHTML(year)}" ${state.targetYearLevels.includes(year) ? "checked" : ""}> ${escapeHTML(year)}</label>
                        `).join("")}
                      </div>
                      <small class="ce-hint">Select specific year levels, or leave “All Year Level” selected.</small>
                    </fieldset>
                    <div class="ce-field" id="wrap-targetSections">
                      <label for="targetSectionsMode">Target Section</label>
                      <select id="targetSectionsMode" name="targetSectionsMode" class="ce-select">
                        <option value="all" ${state.targetSections.length ? "" : "selected"}>All Sections</option>
                        <option value="others" ${state.targetSections.length ? "selected" : ""}>Others</option>
                      </select>
                      <div id="targetSectionsCustomWrap" ${state.targetSections.length ? "" : "hidden"}>
                        <label for="targetSections">Specific section(s)</label>
                        <div class="ce-chips-container" id="targetSectionsContainer">
                          <div id="targetSectionsList" class="ce-chips-list"></div>
                          <input type="text" id="targetSections" name="targetSections" class="ce-chip-input" placeholder="e.g. 1-1" aria-describedby="error-targetSections" autocomplete="off">
                        </div>
                        <small class="ce-hint">Press Enter or comma to add each section.</small>
                        <p class="ce-error" id="error-targetSections" hidden></p>
                      </div>
                    </div>
                  </div>
                </div>

                <div class="ce-field ce-field--full">
                  <div class="ce-fields-grid">
                    <div class="ce-field" id="wrap-attendanceRequirement">
                      <label for="attendanceRequirement" class="ce-label">Participation Requirement</label>
                      <select id="attendanceRequirement" name="attendanceRequirement" class="ce-select" required aria-describedby="error-attendanceRequirement">
                        <option value="optional" ${state.attendanceRequirement === "optional" ? "selected" : ""}>Optional</option>
                        <option value="required" ${state.attendanceRequirement === "required" ? "selected" : ""}>Required</option>
                      </select>
                      <p class="ce-error" id="error-attendanceRequirement" hidden></p>
                    </div>
                    <div class="ce-field ce-field--full" id="wrap-attendanceHighlyEncouraged">
                      <label>
                        <input type="checkbox" id="attendanceHighlyEncouraged" name="attendanceHighlyEncouraged" ${state.attendanceHighlyEncouraged ? "checked" : ""}>
                        Highly Encouraged
                      </label>
                      <small class="ce-hint">Optionally highlight attendance for selected year levels.</small>
                    </div>
                    <fieldset class="ce-field ce-field--full" id="wrap-highlyEncouragedYearLevels" hidden>
                      <legend>Highly Encouraged year levels</legend>
                      <div class="ce-audience-options">
                        ${TARGET_YEARS.map((year) => `
                          <label><input type="checkbox" class="ce-highly-encouraged-year" name="highlyEncouragedYearLevels" value="${escapeHTML(year)}" ${state.highlyEncouragedYearLevels.includes(year) ? "checked" : ""}> ${escapeHTML(year)}</label>
                        `).join("")}
                      </div>
                      <small class="ce-hint">Choose at least one year level when this option is enabled.</small>
                      <p class="ce-error" id="error-highlyEncouragedYearLevels" hidden></p>
                    </fieldset>
                  </div>
                </div>

                <!-- Partner Organizations -->
                <div class="ce-field ce-field--full ce-partner-section" id="wrap-partnerOrgs">
                  <div class="ce-partner-header">
                    <div class="ce-partner-title-wrap">
                      <h3 class="ce-partner-title">Partner organizations</h3>
                      <p class="ce-partner-subtitle">Choose one or more registered organizations and assign each a role.</p>
                    </div>
                    <label class="ce-collab-checkbox-label">
                      <input type="checkbox" id="isCollaboration" name="isCollaboration" ${state.isCollaboration ? "checked" : ""}>
                      <span class="ce-collab-custom-box">
                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3">
                          <polyline points="20 6 9 17 4 12"></polyline>
                        </svg>
                      </span>
                      <span class="ce-collab-text">Collaboration</span>
                    </label>
                  </div>

                  <div class="ce-partner-body" id="partnerBody" ${state.isCollaboration ? "" : 'style="display:none;"'}>
                    <div class="ce-partner-add-row">
                      <select id="partnerOrgSelect" class="ce-select" aria-label="Select organization">
                        <option value="" disabled selected>Select organization...</option>
                        ${partnerOrgsPool.map(org => `<option value="${escapeHTML(org.id)}">${escapeHTML(org.name)} - ${escapeHTML(org.subtitle)}</option>`).join("")}
                      </select>
                      <select id="partnerRoleSelect" class="ce-select" aria-label="Role">
                        <option value="Co-Organizer" selected>Co-Organizer</option>
                        <option value="Sponsor">Sponsor</option>
                        <option value="Partner">Partner</option>
                      </select>
                      <button type="button" id="btnAddPartner" class="ce-btn-add-partner">+ Add</button>
                    </div>

                    <div class="ce-partner-list" id="partnerOrgList">
                      <!-- Dynamic partner item cards -->
                    </div>

                    <div class="ce-collab-notes-wrap">
                      <label for="collaborationNotes" class="ce-label">Collaboration notes</label>
                      <textarea id="collaborationNotes" name="collaborationNotes" rows="3" placeholder="Responsibilities, deliverables, cost sharing...">${escapeHTML(state.collaborationNotes || "")}</textarea>
                    </div>
                  </div>
                </div>

                <!-- External Guests or Speakers -->
                <div class="ce-field ce-field--full ce-guests-section" id="wrap-externalGuests">
                  <div class="ce-guests-header">
                    <div class="ce-guests-title-wrap">
                      <h3 class="ce-guests-title">External guests or speakers</h3>
                      <p class="ce-guests-subtitle">Add one entry per guest. Guests do not need RECOVIBE accounts.</p>
                    </div>
                    <button type="button" id="btnAddGuest" class="ce-btn-add-guest">+ Add guest</button>
                  </div>

                  <div class="ce-guests-list" id="externalGuestsList">
                    <!-- Dynamic guest cards -->
                  </div>
                  <p class="ce-error" id="error-externalGuests" hidden></p>
                </div>

                <!-- Hidden outside guests toggle input for sequential approver sync -->
                <input type="checkbox" id="outsideGuests" name="outsideGuests" style="display:none;" ${state.outsideGuests ? "checked" : ""}>

                <div class="ce-field ce-field--full" id="wrap-approverList">
                  <div class="ce-label-split" style="margin-bottom: 8px;">
                    <label id="approverListLabel">Sequential Approval Steps <span class="ce-req">*</span></label>
                    <span class="ce-counter" id="approverCountText">${getSelectedApprovalStages().length} approvers selected</span>
                  </div>
                  <p class="ce-hint" style="margin-bottom: 12px;">
                    Approvals run sequentially in ${getSelectedApprovalStages().length} steps. Each step opens only after the one before approves. Unticked approvers are skipped and the rest are numbered by position.
                  </p>
                  <div class="ce-approver-list" id="approverList">
                    <!-- Dynamic approver items -->
                  </div>
                  <p class="ce-error" id="error-approvers" hidden></p>
                </div>
              </div>
            </section>

            <!-- Card 4: Registration -->
            <section class="ce-card" id="card-registration" data-wizard-step="4">
              <div class="ce-card-header">
                <h2 class="ce-card-title">4. Registration Information</h2>
              </div>
              <div class="ce-fields-grid">
                <!-- Registration Start -->
                <div class="ce-field ${state.highlightedFields.has("registrationStart") ? "is-copied-highlight" : ""}" id="wrap-registrationStart">
                  <label for="registrationStart">Registration Start <span class="ce-req">*</span></label>
                  <input type="datetime-local"
                         id="registrationStart"
                         name="registrationStart"
                         value="${escapeHTML(initialRegStart)}"
                         min="${escapeHTML(getManilaDateTimeString())}"
                         required
                         aria-describedby="hint-registrationStart">
                  <small class="ce-hint" id="hint-registrationStart">Date and time when registration opens.</small>
                </div>

                <!-- Registration End (no later than the event start) -->
                <div class="ce-field ${state.highlightedFields.has("registrationEnd") || state.highlightedFields.has("registrationDeadline") ? "is-copied-highlight" : ""}" id="wrap-registrationEnd">
                  <div class="ce-label-split">
                    <label for="registrationEnd">Registration End <span class="ce-req">*</span></label>
                    <button type="button" class="ce-text-link" id="btnResetAutoDeadline" title="Reset to event start time">Reset to auto</button>
                  </div>
                  <input type="datetime-local"
                         id="registrationEnd"
                         name="registrationEnd"
                         value="${escapeHTML(initialRegEnd)}"
                         min="${escapeHTML(initialRegStart)}"
                         max="${escapeHTML(initialMaxRegEnd)}"
                         required
                         aria-describedby="hint-registrationEnd">
                  <input type="hidden" id="registrationDeadline" name="registrationDeadline" value="${escapeHTML(initialRegEnd)}">
                  <small class="ce-hint" id="hint-registrationEnd">Must be at or before the event start time.</small>
                </div>

              </div>
            </section>

            <!-- Card 5: Event Details -->
            <section class="ce-card" id="card-details" data-wizard-step="5">
              <div class="ce-card-header">
                <h2 class="ce-card-title">5. Event Details & Faculty</h2>
              </div>
              <div class="ce-fields-grid">
                <div class="ce-field ce-field--full" id="wrap-description">
                  <div class="ce-label-split">
                    <label for="description">Event Description <span class="ce-req">*</span></label>
                    <span class="ce-counter" id="descCharCounter">0 / 1500</span>
                  </div>
                  <textarea id="description"
                            name="description"
                            rows="4"
                            minlength="20"
                            maxlength="1500"
                            placeholder="Provide a comprehensive summary of the event objectives, agenda, and target outcomes..."></textarea>
                  <small class="ce-hint">Explain what participants will do and what they should expect.</small>
                </div>

                <!-- Rationale: Just like Event Description -->
                <div class="ce-field ce-field--full" id="wrap-rationale">
                  <div class="ce-label-split">
                    <label for="rationale">Rationale <span class="ce-req">*</span></label>
                    <span class="ce-counter" id="rationaleCharCounter">0 / 1500</span>
                  </div>
                  <textarea id="rationale"
                            name="rationale"
                            rows="4"
                            minlength="20"
                            maxlength="1500"
                            placeholder="Provide the rationale, background, and justification for organizing this event..."></textarea>
                  <small class="ce-hint">Describe the need for the event and the outcomes it is intended to support.</small>
                </div>

                <!-- Objectives (formerly Key Details) with bullet support -->
                <div class="ce-field ce-field--full" id="wrap-keyDetails">
                  <label for="keyDetails">Objectives <small>(1–10 items, 5–300 characters each)</small></label>
                  <textarea id="keyDetails"
                            name="keyDetails"
                            rows="3"
                            placeholder="• Event objective 1&#10;• Event objective 2&#10;• Expected learning outcome"></textarea>
                </div>

                <!-- Requirements & Reminders with bullet support -->
                <div class="ce-field ce-field--full" id="wrap-requirements">
                  <label for="requirements">Requirements & Reminders <small>(up to 20 items, 2–300 characters each)</small></label>
                  <textarea id="requirements"
                            name="requirements"
                            rows="3"
                            placeholder="• Bring valid school ID&#10;• Attire: Business casual&#10;• Install required software"></textarea>
                </div>

                ${isOrganizerPage ? `
                <div class="ce-field ce-field--full" id="wrap-facultyInCharge">
                  <label for="facultyInChargeSearchInput">Faculty In Charge <span class="ce-req">*</span></label>
                  <div class="ce-chips-container ce-faculty-in-charge-container" id="facultyInChargeContainer">
                    <div class="ce-chip" id="facultyInChargeChip" hidden></div>
                    <input type="text"
                           id="facultyInChargeSearchInput"
                           class="ce-chip-input"
                           placeholder="Type to search faculty..."
                           autocomplete="off"
                           aria-controls="facultyInChargeSuggestions"
                           aria-autocomplete="list"
                           aria-expanded="false">
                    <div class="ce-chip-suggestions ce-faculty-in-charge-suggestions" id="facultyInChargeSuggestions" role="listbox" hidden></div>
                  </div>
                  <p class="ce-hint">The faculty member responsible for this event.</p>
                  <p class="ce-inline-hint" id="facultyInChargeDuplicateHint" hidden></p>
                  <p class="ce-error" id="error-facultyInCharge" hidden></p>
                </div>
                ` : ""}

                <!-- Participating Faculty Members (Optional) with No Numbers in Names -->
                <div class="ce-field ce-field--full" id="wrap-facultyChips">
                  <label for="facultySearchInput">Participating Faculty Members <small>(Optional)</small></label>
                  <div class="ce-chips-container" id="facultyChipsContainer">
                    <div id="facultyChipsList" class="ce-chips-list"></div>
                    <input type="text"
                           id="facultySearchInput"
                           class="ce-chip-input"
                           placeholder="Type to search faculty (optional)..."
                           autocomplete="off">
                    <div class="ce-chip-suggestions" id="facultySuggestions" hidden></div>
                  </div>
                  <p class="ce-inline-hint" id="facultyNoNumbersHint" style="color: #b3261e; font-size: 12px; margin-top: 4px;" hidden></p>
                  <p class="ce-inline-hint" id="facultyDuplicateHint" hidden></p>
                  <small class="ce-hint">Participating faculty members who will attend or facilitate (optional).</small>
                  <p class="ce-error" id="error-facultyChips" hidden></p>
                </div>

                <!-- Contact Person Section: Empty by default, No Numbers in Name, 09 Lock on Phone -->
                <div class="ce-field ce-field--full" id="wrap-contactPerson">
                  <h3 style="margin: 10px 0 6px; font-size: 15px; font-weight: 600; color: #241a17;">Contact Person</h3>
                  <div class="ce-fields-grid" style="margin-top: 6px;">
                    <div class="ce-field" id="wrap-contactName">
                      <label for="contactName">Name <span class="ce-req">*</span></label>
                      <input type="text"
                             id="contactName"
                             name="contactName"
                             placeholder="Contact person's full name"
                             value=""
                             maxlength="100"
                             autocomplete="off"
                             required
                             aria-describedby="contactNameNoNumbersHint error-contactName">
                      <p class="ce-inline-hint" id="contactNameNoNumbersHint" style="color: #b3261e; font-size: 12px; margin-top: 4px;" hidden></p>
                      <p class="ce-error" id="error-contactName" hidden></p>
                    </div>

                    <div class="ce-field" id="wrap-contactEmail">
                      <label for="contactEmail">Email <span class="ce-req">*</span></label>
                      <input type="email"
                             id="contactEmail"
                             name="contactEmail"
                             placeholder="name@pup.edu.ph"
                             value=""
                             autocomplete="off"
                             required
                             aria-describedby="error-contactEmail">
                      <p class="ce-error" id="error-contactEmail" hidden></p>
                    </div>

                    <div class="ce-field" id="wrap-contactPhone">
                      <label for="contactPhone">Contact Number <small>(Optional)</small></label>
                      <input type="tel"
                             id="contactPhone"
                             name="contactPhone"
                             value="09"
                             maxlength="11"
                             inputmode="numeric"
                             autocomplete="tel"
                             aria-describedby="contactPhoneHelp error-contactPhone"
                             aria-label="Contact Number (Optional); the 09 prefix is fixed"
                             aria-description="The 09 prefix is fixed and cannot be removed.">
                      <p class="ce-field-hint" id="contactPhoneHelp">Optional. Format: 09XXXXXXXXX.</p>
                      <p class="ce-error" id="error-contactPhone" hidden></p>
                    </div>
                  </div>
                </div>
              </div>
            </section>

            <!-- Supporting Documents -->
            <section class="ce-card" id="card-documents" data-wizard-step="5">
              <div class="ce-card-header">
                <h2 class="ce-card-title">Supporting Documents</h2>
              </div>

              <!-- Documents for Admin review -->
              <div class="ce-admin-docs-container">
                <div class="ce-admin-docs-title-bar">
                  <h3 class="ce-admin-docs-title">Documents for Admin review</h3>
                </div>
                <div class="ce-admin-docs-list" id="adminDocsList">
                </div>
              </div>

              <!-- Audience Downloadable Documents (Optional) -->
              <div class="ce-dropzone-group" id="wrap-participantDocs" style="margin-top: 24px;">
                <div class="ce-dropzone-title-bar">
                  <h3 class="ce-dropzone-title">Audience Downloadable Documents <small>(Optional)</small></h3>
                </div>
                <div id="participantDocsUploader"></div>
              </div>
            </section>
            <section class="ce-card ce-review-card" id="card-review" data-wizard-step="6" aria-labelledby="reviewTitle">
              <div class="ce-card-header">
                <h2 class="ce-card-title" id="reviewTitle">6. Review your event</h2>
              </div>
              <p class="ce-hint">Check the event details below before submitting for approval.</p>
              <div class="ce-review-grid">
                <section class="ce-review-group">
                  <div class="ce-review-group-header">
                    <h3>Identity &amp; Categories</h3>
                    <button type="button" class="ce-review-edit" data-wizard-edit-step="1">Edit</button>
                  </div>
                  <dl class="ce-review-list ce-review-list--two-column">
                    <div class="ce-review-list__item--wide"><dt>Event title</dt><dd id="reviewEventName">Not provided</dd></div>
                    <div><dt>Event organizer</dt><dd id="reviewOrganizer">N/A</dd></div>
                    <div><dt>Organization / event source</dt><dd id="reviewEventSource">N/A</dd></div>
                    <div><dt>Categories</dt><dd id="reviewCategories">None</dd></div>
                    <div><dt>Favorite after publish</dt><dd id="reviewFavorite">No</dd></div>
                    <div class="ce-review-list__item--wide"><dt>Event poster / banner</dt><dd id="reviewPoster">Not provided</dd></div>
                  </dl>
                </section>
                <section class="ce-review-group">
                  <div class="ce-review-group-header">
                    <h3>Schedule &amp; Venue</h3>
                    <button type="button" class="ce-review-edit" data-wizard-edit-step="2">Edit</button>
                  </div>
                  <dl class="ce-review-list ce-review-list--two-column">
                    <div class="ce-review-list__item--wide"><dt>Date(s)</dt><dd id="reviewDates">N/A</dd></div>
                    <div class="ce-review-list__item--wide"><dt>Recurrence</dt><dd id="reviewRecurrence">Does not repeat</dd></div>
                    <div><dt>Daily schedule</dt><dd id="reviewSchedulePattern">N/A</dd></div>
                    <div><dt>Start &amp; end time</dt><dd id="reviewTimes">N/A</dd></div>
                    <div class="ce-review-list__item--wide"><dt>Venue(s), campus, building &amp; room(s)</dt><dd id="reviewVenue">Not selected</dd></div>
                    <div class="ce-review-list__item--wide"><dt>Venue type</dt><dd id="reviewVenueType">N/A</dd></div>
                    <div><dt>Expected attendees</dt><dd id="reviewExpectedAttendees">N/A</dd></div>
                    <div><dt>Venue maximum capacity</dt><dd id="reviewVenueMaximum">N/A</dd></div>
                  </dl>
                </section>
                <section class="ce-review-group ce-review-group--wide">
                  <div class="ce-review-group-header">
                    <h3>Audience &amp; Approvals</h3>
                    <button type="button" class="ce-review-edit" data-wizard-edit-step="3">Edit</button>
                  </div>
                  <dl class="ce-review-list ce-review-list--three-column">
                    <div><dt>Audience</dt><dd id="reviewAudience">Not selected</dd></div>
                    <div><dt>Participation requirement</dt><dd id="reviewParticipationRequirement">N/A</dd></div>
                    <div><dt>Target organization(s)</dt><dd id="reviewTargetOrganizations">None</dd></div>
                    <div><dt>Target department(s)</dt><dd id="reviewTargetDepartments">None</dd></div>
                    <div><dt>Required year level(s)</dt><dd id="reviewTargetYears">All year levels</dd></div>
                    <div><dt>Course(s)</dt><dd id="reviewTargetCourses">N/A</dd></div>
                    <div><dt>Section(s)</dt><dd id="reviewTargetSections">All sections</dd></div>
                    <div><dt>Highly encouraged attendance</dt><dd id="reviewHighlyEncouraged">No</dd></div>
                    <div><dt>Highly encouraged year level(s)</dt><dd id="reviewHighlyEncouragedYears">N/A</dd></div>
                    <div><dt>Collaboration</dt><dd id="reviewCollaboration">No</dd></div>
                    <div><dt>Partner organization(s) &amp; role(s)</dt><dd id="reviewPartners">None</dd></div>
                    <div><dt>Collaboration notes</dt><dd id="reviewCollaborationNotes">N/A</dd></div>
                    <div><dt>External guests / speakers</dt><dd id="reviewExternalGuests">None</dd></div>
                    <div class="ce-review-list__item--wide"><dt>Sequential approval steps</dt><dd id="reviewApprovalStages">N/A</dd></div>
                  </dl>
                </section>
                <section class="ce-review-group ce-review-group--wide">
                  <div class="ce-review-group-header">
                    <h3>Registration</h3>
                    <button type="button" class="ce-review-edit" data-wizard-edit-step="4">Edit</button>
                  </div>
                  <dl class="ce-review-list ce-review-list--two-column">
                    <div><dt>Registration availability</dt><dd id="reviewRegistrationAvailability">N/A</dd></div>
                    <div><dt>Registration opens</dt><dd id="reviewRegistrationStart">N/A</dd></div>
                    <div><dt>Registration closes</dt><dd id="reviewRegistrationEnd">N/A</dd></div>
                    <div><dt>Registration limit / slots</dt><dd id="reviewRegistrationLimit">Uses event capacity</dd></div>
                  </dl>
                </section>
                <section class="ce-review-group ce-review-group--wide">
                  <div class="ce-review-group-header">
                    <h3>Event Details &amp; Supporting Documents</h3>
                    <button type="button" class="ce-review-edit" data-wizard-edit-step="5">Edit</button>
                  </div>
                  <dl class="ce-review-list ce-review-list--two-column">
                    <div class="ce-review-list__item--wide"><dt>Description</dt><dd id="reviewDescription">Not provided</dd></div>
                    <div class="ce-review-list__item--wide"><dt>Rationale</dt><dd id="reviewRationale">Not provided</dd></div>
                    <div class="ce-review-list__item--wide"><dt>Objectives</dt><dd id="reviewObjectives">N/A</dd></div>
                    <div class="ce-review-list__item--wide"><dt>Rules &amp; reminders</dt><dd id="reviewRequirements">N/A</dd></div>
                    <div><dt>Contact person name</dt><dd id="reviewContactName">N/A</dd></div>
                    <div><dt>Contact person email</dt><dd id="reviewContactEmail">N/A</dd></div>
                    <div><dt>Contact number</dt><dd id="reviewContactPhone">N/A</dd></div>
                    <div class="ce-review-list__item--wide"><dt>Faculty in charge</dt><dd id="reviewFacultyInCharge">N/A</dd></div>
                    <div class="ce-review-list__item--wide"><dt>Participating faculty members</dt><dd id="reviewParticipatingFaculty">None</dd></div>
                    <div><dt>Admin review documents</dt><dd id="reviewAdminDocuments">N/A</dd></div>
                    <div><dt>Participant documents / links</dt><dd id="reviewParticipantDocuments">None</dd></div>
                  </dl>
                </section>
              </div>
            </section>
          </form>
        </div>

        <!-- Right Column: Sticky Side Panel (Live Preview & Readiness Checklist) -->
        <aside class="ce-side-panel">
          <!-- Card A: Live Event Preview -->
          <div class="ce-preview-card" aria-live="polite">
            <div class="ce-preview-header-area">
              <span class="ce-preview-kicker">Live Event Preview</span>
              <div class="ce-preview-meta-row">
                <span class="ce-preview-type">Campus Event</span>
                <span class="ce-preview-status" id="previewStatus">Draft</span>
              </div>
            </div>

            <h3 class="ce-preview-title" id="previewTitle" title="Untitled Event">Untitled Event</h3>

            <div class="ce-preview-chips-row">
              <span class="ce-preview-source" id="previewSource">Source: ${escapeHTML(defaultEventSource || "Not specified")}</span>
              <div class="ce-preview-tags" id="previewTags">
                <span class="ce-preview-tag">General</span>
              </div>
            </div>

            <div class="ce-preview-details-list">
              <div class="ce-preview-detail">
                <svg class="ce-preview-icon" aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <rect x="3" y="4" width="18" height="18" rx="2" ry="2"/>
                  <line x1="16" y1="2" x2="16" y2="6"/>
                  <line x1="8" y1="2" x2="8" y2="6"/>
                  <line x1="3" y1="10" x2="21" y2="10"/>
                </svg>
                <span class="ce-preview-text is-muted" id="previewDateTime">Date and time not set</span>
              </div>

              <div class="ce-preview-detail">
                <svg class="ce-preview-icon" aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/>
                  <circle cx="12" cy="10" r="3"/>
                </svg>
                <span class="ce-preview-text is-muted" id="previewVenue">Venue not set</span>
              </div>

              ${isOrganizerPage ? `
              <div class="ce-preview-detail">
                <svg class="ce-preview-icon" aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/>
                  <circle cx="9" cy="7" r="4"/>
                  <path d="M23 21v-2a4 4 0 0 0-3-3.87"/>
                  <path d="M16 3.13a4 4 0 0 1 0 7.75"/>
                </svg>
                <span class="ce-preview-text is-muted" id="previewFacultyInCharge">Faculty in charge not set</span>
              </div>
              ` : ""}

              <div class="ce-preview-detail">
                <svg class="ce-preview-icon" aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/>
                  <circle cx="9" cy="7" r="4"/>
                  <path d="M23 21v-2a4 4 0 0 0-3-3.87"/>
                  <path d="M16 3.13a4 4 0 0 1 0 7.75"/>
                </svg>
                <span class="ce-preview-text is-muted" id="previewCapacity">Capacity not specified</span>
              </div>

              <div class="ce-preview-detail">
                <svg class="ce-preview-icon" aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <circle cx="12" cy="12" r="10"></circle>
                  <polyline points="12 6 12 12 14 14"></polyline>
                </svg>
                <span class="ce-preview-text is-muted" id="previewDeadline">Deadline not set</span>
              </div>

              <div class="ce-preview-detail">
                <svg class="ce-preview-icon" aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <circle cx="12" cy="12" r="10"></circle>
                  <path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"></path>
                  <path d="M2 12h20"></path>
                </svg>
                <div class="ce-preview-targets-wrap">
                  <span class="ce-preview-target-badge" id="previewTargetYear">Target: All Levels</span>
                  <span class="ce-preview-dot-sep">·</span>
                  <span class="ce-preview-org-badge" id="previewOrganizer">${escapeHTML(readOnlyOrganizerValue)}</span>
                </div>
              </div>
            </div>
          </div>

          <!-- Card B: Event Readiness Checklist -->
          <div class="ce-checks-card">
            <div class="ce-checks-header">
              <h2 class="ce-checks-title">Event Readiness</h2>
              <span class="ce-checks-badge" id="checksBadge" aria-live="polite">0 of ${isOrganizerPage ? 9 : 8} Ready</span>
            </div>
            <div class="ce-checks-progress-track" aria-hidden="true">
              <div class="ce-checks-progress-bar" id="checksProgressBar"></div>
            </div>
            <p class="ce-checks-subtitle">All requirements must be fulfilled before submission.</p>
            <ul class="ce-checks-list" id="checksList" aria-live="polite">
              <li class="ce-check-item is-failed" id="check-name">
                <span class="ce-check-icon" aria-hidden="true">✕</span>
                <span class="ce-check-status-sr sr-only">Not yet: </span>
                <span class="ce-check-label">Event name provided (5-150 chars)</span>
              </li>
              <li class="ce-check-item is-failed" id="check-category">
                <span class="ce-check-icon" aria-hidden="true">✕</span>
                <span class="ce-check-status-sr sr-only">Not yet: </span>
                <span class="ce-check-label">1 to 3 categories selected</span>
              </li>
              <li class="ce-check-item is-failed" id="check-times">
                <span class="ce-check-icon" aria-hidden="true">✕</span>
                <span class="ce-check-status-sr sr-only">Not yet: </span>
                <span class="ce-check-label">Time End is after Time Start</span>
              </li>
              <li class="ce-check-item is-failed" id="check-conflict">
                <span class="ce-check-icon" aria-hidden="true">✕</span>
                <span class="ce-check-status-sr sr-only">Not yet: </span>
                <span class="ce-check-label">No venue booking conflict</span>
              </li>
              <li class="ce-check-item is-failed" id="check-deadline">
                <span class="ce-check-icon" aria-hidden="true">✕</span>
                <span class="ce-check-status-sr sr-only">Not yet: </span>
                <span class="ce-check-label">Registration end is at or before event start time</span>
              </li>
              <li class="ce-check-item is-failed" id="check-capacity">
                <span class="ce-check-icon" aria-hidden="true">✕</span>
                <span class="ce-check-status-sr sr-only">Not yet: </span>
                <span class="ce-check-label">Capacity is within venue limit</span>
              </li>
              <li class="ce-check-item is-failed" id="check-contact">
                <span class="ce-check-icon" aria-hidden="true">✕</span>
                <span class="ce-check-status-sr sr-only">Not yet: </span>
                <span class="ce-check-label">Contact person name and valid email</span>
              </li>
              <li class="ce-check-item is-failed" id="check-approvalDocs">
                <span class="ce-check-icon" aria-hidden="true">✕</span>
                <span class="ce-check-status-sr sr-only">Not yet: </span>
                <span class="ce-check-label">Admin proposal documents link</span>
              </li>
              ${isOrganizerPage ? `
              <li class="ce-check-item is-failed" id="check-facultyInCharge">
                <span class="ce-check-icon" aria-hidden="true">✕</span>
                <span class="ce-check-status-sr sr-only">Not yet: </span>
                <span class="ce-check-label">Faculty in charge selected</span>
              </li>
              ` : ""}
            </ul>
          </div>
          <section class="ce-help-card" aria-labelledby="createEventHelpTitle">
            <h2 class="ce-help-title" id="createEventHelpTitle">Need help?</h2>
            <details>
              <summary>What should I prepare first?</summary>
              <p>Start with the event name, category, dates, and venue. Then complete audience, registration, and event details before reviewing.</p>
            </details>
            <details>
              <summary>What makes a useful event identity?</summary>
              <p>Use a specific title and select only the categories that accurately describe the event.</p>
            </details>
            <details>
              <summary>What should I check in the schedule?</summary>
              <p>Confirm the dates, start and end times, venue, capacity, and any required online meeting details.</p>
            </details>
            <details>
              <summary>How do I set audience and registration?</summary>
              <p>Choose who may attend, then check the registration window and attendance requirements.</p>
            </details>
            <details>
              <summary>What belongs in the event details?</summary>
              <p>Write a clear description and rationale, provide contact information, and attach the required review documents.</p>
            </details>
            <details>
              <summary>What happens during review?</summary>
              <p>Check the summary and readiness items. You can use Back to revisit any step before submitting.</p>
            </details>
          </section>
        </aside>
      </div>

      <!-- Sticky Bottom Action Bar with favorites, draft saving, and wizard navigation -->
      <footer class="ce-bottom-bar">
        <div class="ce-bottom-bar-inner">
          <div class="ce-bottom-actions ce-bottom-actions-left">
            <button type="button" class="ce-btn-secondary" id="btnWizardBack" hidden>
              Back
            </button>
            <button type="button" class="ce-btn-secondary" id="btnCancelEvent">
              Cancel
            </button>
          </div>
          <div class="ce-bottom-actions ce-bottom-actions-right">
            <button type="button" class="ce-btn-secondary ${state.favoriteTemplateFingerprint ? "is-active" : ""}" id="btnFavoriteTemplate" aria-pressed="${Boolean(state.favoriteTemplateFingerprint)}">
              ${state.favoriteTemplateFingerprint ? "★ Added to Favorites" : "☆ Add to Favorites"}
            </button>
            <button type="button" class="ce-btn-secondary" id="btnSaveDraft">
              Save as Draft
            </button>
            <button type="button" class="ce-btn-primary" id="btnWizardContinue">
              Continue →
            </button>
            <button type="button" class="ce-btn-primary" id="btnSubmitApproval" hidden>
              ${requireApproval ? "Submit for Approval" : "Publish Event"}
            </button>
          </div>
        </div>
      </footer>

      <!-- Confirmation Pop-Up Modal -->
      <div class="ce-dialog-layer" id="ceConfirmModal" role="alertdialog" aria-modal="true" aria-labelledby="confirmModalTitle" hidden>
        <div class="ce-confirm">
          <h2 id="confirmModalTitle">Confirm Action</h2>
          <p id="confirmModalText">Are you sure you want to proceed?</p>
          <div class="ce-confirm-summary" id="confirmModalSummary" style="display:none;"></div>
          <p class="ce-confirm-explainer" id="confirmModalExplainer" style="display:none;"></p>
          <div class="ce-confirm-checkbox-wrap" id="confirmModalCheckboxWrap" style="display:none;">
            <label class="ce-confirm-checkbox-label">
              <input type="checkbox" id="confirmModalCheckbox" class="ce-confirm-checkbox-input" />
              <span id="confirmModalCheckboxText" class="ce-confirm-checkbox-text">I confirm the details are accurate and ready for review.</span>
            </label>
          </div>
          <div class="ce-confirm-actions">
            <button type="button" class="ce-btn-secondary" id="confirmModalCancelBtn">Cancel</button>
            <button type="button" class="ce-btn-primary" id="confirmModalPrimaryBtn">Confirm</button>
          </div>
        </div>
      </div>
    `;
  }

  // 13. Mode Switch Handler
  function handleModeSwitch(newMode) {
    if (state.mode === newMode) return;
    if (state.dirty) {
      showConfirmModal({
        title: "Discard Changes?",
        text: "You have unsaved changes in this form. Switching modes will discard them. Continue?",
        confirmText: "Discard",
        cancelText: "Keep Editing",
        onConfirm: () => {
          state.dirty = false;
          state.isCopied = false;
          state.copiedFrom = null;
          state.editingEventId = null;
          state.activeConfirm = null;
          state.isReusingEvent = false;
          state.addAsFavorite = false;
          if (newMode === "new") {
            state.activeWizardStep = 1;
            state.favoriteTemplateFingerprint = "";
          }
          if (newMode === "existing") {
            state.reuseLoading = !(sharedEventRecordsLoaded && sharedReuseLibraryLoaded);
          }
          state.mode = newMode;
          render();
        },
      });
      return;
    }
    state.isReusingEvent = false;
    state.addAsFavorite = false;
    if (newMode === "new") {
      state.activeWizardStep = 1;
      state.favoriteTemplateFingerprint = "";
    }
    if (newMode === "existing") {
      state.isCopied = false;
      state.copiedFrom = null;
      state.editingEventId = null;
      state.activeConfirm = null;
      state.reuseLoading = !(sharedEventRecordsLoaded && sharedReuseLibraryLoaded);
    }
    state.mode = newMode;
    render();
  }

  async function loadDraftForEditing(uid) {
    const draftId = new URLSearchParams(location.search).get("draft");
    if (!draftId) return;
    try {
      const snapshot = await get(ref(rtdb, `drafts/${uid}/${draftId}`));
      const draft = snapshot.val();
      if (!draft || draft.status !== "draft") {
        showToast("We couldn't find that draft in your list.");
        return;
      }
      state.draftId = draftId;
      state.firestoreDraftId = String(draft.firestoreDraftId || draft.eventId || "") || null;
      if (draft.eventId) {
        if (draft.isResubmission === true) {
          state.submissionEventId = String(draft.eventId);
          state.editingEventId = null;
        } else {
          state.editingEventId = String(draft.eventId);
        }
      }
      prefillFormFromEvent(draft, true);
      state.dirty = false;
    } catch (error) {
      console.error("Could not load event draft:", error);
      showToast("Couldn't load this draft. Please try again.");
    }
  }

  // 14. Prefill Form from Copied/Existing Event
  function prefillFormFromEvent(ev, preserveDates = false, isReuse = false) {
    state.isCopied = true;
    state.copiedFrom = ev;
    state.isReusingEvent = isReuse;
    state.addAsFavorite = isReuse ? false : ev.favorite === true;
    state.mode = "new";
    state.dirty = true;
    state.deadlineManuallyEdited = true;
    const savedApprovalSteps = new Set([
      ...getStages(ev),
      ...(Array.isArray(ev.approvalSteps) ? ev.approvalSteps : []),
      ...(Array.isArray(ev.approvers) ? ev.approvers : []),
    ].map(String));
    state.selectedApprovers = getFormApprovalStageOptions()
      .filter((stage) =>
        isFormApprovalStageRequired(stage) ||
        (
          (reserveAutoApprovalEnabled || !isSirAbelidaApprovalStage(stage)) &&
          (savedApprovalSteps.has(String(stage.id)) ||
            savedApprovalSteps.has(String(stage.key)))
        ),
      )
      .map((stage) => stage.id);

    state.highlightedFields = new Set(["eventDate", "timeStart", "timeEnd", "category"]);

    if (Array.isArray(ev.categories) && ev.categories.length > 0) {
      state.selectedCategories = [...ev.categories.slice(0, 3)];
    } else if (ev.category) {
      state.selectedCategories = String(ev.category)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 3);
    } else {
      state.selectedCategories = [];
    }

    if (Array.isArray(ev.participatingFaculty)) {
      state.participatingFaculty = [...ev.participatingFaculty];
    } else {
      state.participatingFaculty = [];
    }
    const savedFacultyInCharge = ev.facultyInCharge || ev.faculty_in_charge || null;
    state.facultyInCharge = savedFacultyInCharge && typeof savedFacultyInCharge === "object"
      ? { ...savedFacultyInCharge }
      : savedFacultyInCharge
        ? { id: String(savedFacultyInCharge), name: String(savedFacultyInCharge) }
        : null;

    state.adminDocuments = Array.isArray(ev.adminDocuments)
      ? ev.adminDocuments.filter((item) => item && typeof item === "object" && item.slot)
      : Array.isArray(ev.approvalDocuments)
        ? ev.approvalDocuments.filter((item) => item && typeof item === "object" && item.slot)
        : [];
    const savedParticipantDocuments = Array.isArray(ev.participantDocuments)
      ? ev.participantDocuments
      : Array.isArray(ev.attachments)
        ? ev.attachments
        : [];
    state.participantDocs = [...savedParticipantDocuments];

    const hasSavedTargetAudience = typeof ev.targetAudience === "string" &&
      ev.targetAudience.trim().length > 0;
    const hasSavedTargetYear = Object.prototype.hasOwnProperty.call(ev, "targetYear") ||
      Object.prototype.hasOwnProperty.call(ev, "targetYearLevels");
    const hasSavedTargetSections = Object.prototype.hasOwnProperty.call(ev, "targetSections");
    state.targetAudience = isReuse && !hasSavedTargetAudience
      ? ""
      : normalizeTargetAudience(ev.targetAudience);
    state.targetDepartments = Array.isArray(ev.targetDepartments) ? [...ev.targetDepartments] : [];
    state.targetOrganizations = Array.isArray(ev.targetOrganizations)
      ? [...ev.targetOrganizations]
      : Array.isArray(ev.targetOrgs)
        ? [...ev.targetOrgs]
        : [];
    state.targetYearLevels = Array.isArray(ev.targetYearLevels)
      ? [...ev.targetYearLevels]
      : ev.targetYear && ev.targetYear !== "All Levels"
        ? String(ev.targetYear).split(",").map((year) => year.trim()).filter((year) => TARGET_YEARS.includes(year))
        : [];
    state.targetSections = normalizeTargetSections(ev.targetSections);
    state.attendanceRequirement = attendanceRequirementForEvent(ev);
    state.attendanceHighlyEncouraged = attendanceHighlyEncouragedForEvent(ev);
    state.attendanceTargetYearLevels = attendanceTargetYearLevelsForEvent(ev);
    state.highlyEncouragedYearLevels = highlyEncouragedYearLevelsForEvent(ev);
    if (state.attendanceRequirement === "required" &&
        state.targetYearLevels.length === 0 &&
        state.attendanceTargetYearLevels.length > 0) {
      state.targetYearLevels = [...state.attendanceTargetYearLevels];
    }
    state.isCollaboration = ev.isCollaboration !== undefined ? Boolean(ev.isCollaboration) : Boolean(Array.isArray(ev.partnerOrganizations) && ev.partnerOrganizations.length > 0);
    state.partnerOrganizations = Array.isArray(ev.partnerOrganizations) ? [...ev.partnerOrganizations] : [];
    state.collaborationNotes = ev.collaborationNotes || "";
    state.externalGuests = Array.isArray(ev.externalGuests) ? [...ev.externalGuests] : [];
    state.outsideGuests = Boolean((state.externalGuests && state.externalGuests.length > 0) || ev.outsideGuests);
    state.recurrence = ev.recurrence && typeof ev.recurrence === "object"
      ? { ...ev.recurrence }
      : null;

    render();

    const form = document.getElementById("createEventMainForm");
    if (form) {
      if (form.eventName) form.eventName.value = ev.title || ev.eventName || "";
      if (form.eventSource) {
        const savedEventSource = ev.eventSource || ev.source || "";
        form.eventSource.value = isReuse
          ? (savedEventSource ? normalizeEventSource(savedEventSource) : "")
          : defaultEventSource;
      }
      if (form.targetYear) {
        const savedTargetYear = typeof ev.targetYear === "string" ? ev.targetYear.trim() : "";
        const targetYearValue = state.targetYearLevels.join(", ") || savedTargetYear;
        form.targetYear.value = isReuse
          ? (hasSavedTargetYear ? targetYearValue : "")
          : (targetYearValue || "All Levels");
      }
      if (form.targetAudience) {
        if (isReuse && !hasSavedTargetAudience) {
          state.targetAudience = "";
          form.targetAudience.selectedIndex = -1;
        } else {
          form.targetAudience.value = state.targetAudience;
        }
      }
      syncTargetSectionControlFromState();
      if (isReuse && !hasSavedTargetSections) {
        const targetSectionsMode = form.querySelector("#targetSectionsMode");
        if (targetSectionsMode) targetSectionsMode.selectedIndex = -1;
      }
      if (isReuse && !hasSavedTargetYear) {
        const targetAllYears = form.querySelector("#targetAllYears");
        if (targetAllYears) targetAllYears.checked = false;
      }
      if (form.isCollaboration) form.isCollaboration.checked = state.isCollaboration;
      if (form.collaborationNotes) form.collaborationNotes.value = state.collaborationNotes;
      const savedDate = ev.date || ev.dateISO || ev.eventDate || "";
      const nextDate = preserveDates || isReuse
        ? savedDate
        : calculateNextLogicalDate(savedDate);
      if (form.eventDate) form.eventDate.value = nextDate;
      if (form.recurrenceFrequency) {
        form.recurrenceFrequency.value = ev.recurrence?.enabled
          ? String(ev.recurrence.frequency || "none")
          : "none";
      }
      if (form.recurrenceInterval) {
        form.recurrenceInterval.value = String(ev.recurrence?.interval || 1);
      }
      if (form.recurrenceEndDate) {
        form.recurrenceEndDate.value = ev.recurrence?.endDate || "";
        form.recurrenceEndDate.min = nextDate || "";
      }
      if (form.recurrenceOccurrenceCount) {
        form.recurrenceOccurrenceCount.value = ev.recurrence?.occurrenceCount == null
          ? ""
          : String(ev.recurrence.occurrenceCount);
      }
      if (form.eventDateEnd) {
        const savedEndDate = ev.dateEnd || ev.endDate || ev.endDateISO || "";
        const nextEndDate = isReuse
          ? savedEndDate
          : savedEndDate || nextDate;
        form.eventDateEnd.value = isReuse
          ? nextEndDate
          : (nextEndDate >= nextDate ? nextEndDate : nextDate);
        form.eventDateEnd.min = nextDate || "";
      }
      if (form.dailySchedule) {
        form.dailySchedule.value = ev.dailySchedule || (isReuse ? "" : "Same time each day");
      }
      handleDailyScheduleToggle();
      if (form.dailySchedule && form.dailySchedule.value === "Different time by day" && Array.isArray(ev.dailySchedules)) {
        renderDailyScheduleRows();
        ev.dailySchedules.forEach((ds) => {
          const row = document.querySelector(`.ce-daily-schedule-row[data-date="${ds.date}"]`);
          if (row) {
            const s = row.querySelector(".ce-daily-start-input");
            const e = row.querySelector(".ce-daily-end-input");
            if (s && ds.timeStart) s.value = ds.timeStart;
            if (e && ds.timeEnd) e.value = ds.timeEnd;
          }
        });
      }
      const manilaInfo = getManilaDateInfo();
      const eventStartTime = ev.timeStart || getEventStartTimeValue();
      if (form.registrationStart) {
        form.registrationStart.value = ev.registrationStart ||
          (isReuse ? "" : getManilaDateTimeString(Date.now() + 15 * 60 * 1000));
        form.registrationStart.min = getManilaDateTimeString();
      }
      if (form.registrationEnd) {
        form.registrationEnd.value = isReuse
          ? (ev.registrationEnd || ev.registrationDeadline || "")
          : preserveDates
            ? (ev.registrationEnd || ev.registrationDeadline || "")
            : calculateAutoRegistrationEnd(nextDate, eventStartTime);
        form.registrationEnd.min = form.registrationStart?.value || getManilaDateTimeString();
        form.registrationEnd.max = calculateMaxRegistrationEnd(nextDate, eventStartTime);
      }
      if (form.registrationDeadline) {
        form.registrationDeadline.value = form.registrationEnd ? form.registrationEnd.value : "";
      }
      if (form.timeStart) form.timeStart.value = ev.timeStart || (isReuse ? "" : form.timeStart.value);
      if (form.timeEnd) form.timeEnd.value = ev.timeEnd || (isReuse ? "" : form.timeEnd.value);
      if (form.venue) form.venue.value = ev.venue || (isReuse ? "" : form.venue.value);
      if (form.customVenueName) form.customVenueName.value = ev.customVenueName || ev.venueName || ev.building || "";
      if (form.customVenueAddress) form.customVenueAddress.value = ev.customVenueAddress || ev.venueAddress || ev.roomNumber || "";
      if (form.onlineMeetingLink) form.onlineMeetingLink.value = ev.onlineMeetingLink || ev.meetingLink || "";
      if (form.maxCapacity && ev.maxCapacity) form.maxCapacity.value = ev.maxCapacity;
      if (form.description && ev.description) form.description.value = ev.description;
      if (form.rationale && ev.rationale) form.rationale.value = ev.rationale;

      if (form.keyDetails) {
        if (Array.isArray(ev.keyDetails) && ev.keyDetails.length) {
          form.keyDetails.value = ev.keyDetails.map((k) => "• " + String(k).replace(/^[•\-\*]\s*/, "")).join("\n");
        } else if (typeof ev.keyDetails === "string" && ev.keyDetails) {
          form.keyDetails.value = ev.keyDetails;
        } else {
          form.keyDetails.value = isReuse ? "" : "• ";
        }
      }

      if (form.requirements) {
        if (Array.isArray(ev.requirements) && ev.requirements.length) {
          form.requirements.value = ev.requirements.map((r) => "• " + String(r).replace(/^[•\-\*]\s*/, "")).join("\n");
        } else if (typeof ev.requirements === "string" && ev.requirements) {
          form.requirements.value = ev.requirements;
        } else {
          form.requirements.value = isReuse ? "" : "• ";
        }
      }

      if (form.contactName && (ev.contactPerson?.name || ev.contactName)) {
        form.contactName.value = ev.contactPerson?.name || ev.contactName || "";
      }
      if (form.contactEmail && (ev.contactPerson?.email || ev.contactEmail)) {
        form.contactEmail.value = ev.contactPerson?.email || ev.contactEmail || "";
      }
      if (form.contactPhone) {
        const ph = String(ev.contactPerson?.phone || ev.contactPhone || "");
        if (isReuse && !ph.trim()) {
          form.contactPhone.value = "";
        } else {
          const digits = ph.replace(/\D/g, "");
          let suffix = digits;
          if (digits.startsWith("09")) suffix = digits.slice(2);
          else if (digits.startsWith("63")) {
            suffix = digits.slice(2);
            if (suffix.startsWith("9")) suffix = suffix.slice(1);
          } else if (digits.startsWith("0")) suffix = digits.slice(1);
          else if (digits.startsWith("9") && digits.length >= 10) suffix = digits.slice(1);
          form.contactPhone.value = `09${suffix.slice(0, 9)}`;
        }
      }

      checkVenueCapacityHint();
      updateAllReadinessChecks();
      updateLivePreview();
      updateDescCounter();
      updateRationaleCounter();

      const dateField = document.getElementById("wrap-eventDate");
      if (dateField) {
        dateField.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    }
  }

  function consumeReschedulePrefill() {
    if (urlParams.get("reschedule") !== "1") return;
    const storageKey = "recovibe_reschedule_draft";
    const savedPrefill = sessionStorage.getItem(storageKey);
    if (!savedPrefill) return;

    try {
      const event = JSON.parse(savedPrefill);
      if (!event || typeof event !== "object" || Array.isArray(event)) {
        throw new Error("The reschedule details are not valid.");
      }
      prefillFormFromEvent(event, false, true);

      const banner = document.createElement("aside");
      banner.className = "ce-reschedule-prefill-banner";
      banner.setAttribute("role", "status");
      banner.textContent = `Rescheduling ${event.title || event.eventName || "cancelled event"}. Choose a new date, time, and venue; the updated proposal will go through approval again.`;
      root.prepend(banner);
      sessionStorage.removeItem(storageKey);
    } catch (error) {
      console.error("Could not load the cancelled event reschedule details:", error);
      sessionStorage.removeItem(storageKey);
    }
  }

  // 15. Setup Event Listeners & Interactive Handlers
  let saveDraftHandlerBound = false;
  let draftConfirmationOpen = false;
  let favoriteTemplateDirtyHandlerBound = false;

  function updateWizardStepView() {
    const step = Math.min(6, Math.max(1, Number(state.activeWizardStep) || 1));
    state.activeWizardStep = step;
    root.querySelectorAll("[data-wizard-step]").forEach((panel) => {
      panel.hidden = Number(panel.dataset.wizardStep) !== step;
      panel.tabIndex = -1;
    });
    root.querySelectorAll("[data-wizard-indicator]").forEach((indicator) => {
      const indicatorStep = Number(indicator.dataset.wizardIndicator);
      indicator.classList.toggle("is-active", indicatorStep === step);
      indicator.classList.toggle("is-completed", indicatorStep < step);
      if (indicatorStep === step) indicator.setAttribute("aria-current", "step");
      else indicator.removeAttribute("aria-current");
    });

    const count = document.getElementById("wizardStepCount");
    if (count) count.textContent = `STEP ${step} OF 6`;
    const backButton = document.getElementById("btnWizardBack");
    const continueButton = document.getElementById("btnWizardContinue");
    const submitButton = document.getElementById("btnSubmitApproval");
    if (backButton) backButton.hidden = step === 1;
    if (continueButton) {
      continueButton.hidden = false;
      continueButton.textContent = step === 6
        ? root.dataset.reviewSubmitLabel || "Submit for Approval"
        : "Continue →";
    }
    if (submitButton) submitButton.hidden = true;

    const status = document.getElementById("bottomStatusText");
    if (status) {
      status.textContent = step === 6
        ? "Review the summary and readiness checks before submitting."
        : `Step ${step} of 6: complete the required fields, then continue.`;
    }

    if (step === 6) updateWizardReview();
  }

  function updateWizardReview() {
    const form = root.querySelector("#createEventMainForm");
    if (!form) return;
    const valueFor = (id) => String(form.querySelector(`#${id}`)?.value || "").trim();
    const setReviewValue = (id, value, fallback) => {
      const element = document.getElementById(id);
      const text = value == null ? "" : String(value).trim();
      if (element) element.textContent = text || fallback;
    };
    const formatDate = (value) => value ? formatDatePreview(value) : "";
    const formatTime = (value) => {
      const text = String(value || "").trim();
      if (!text || /\b(?:AM|PM)\b/i.test(text)) return text;
      return formatTo12Hr(text);
    };
    const formatDateTime = (value) => {
      const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})$/.exec(value);
      return match ? `${formatDate(match[1])} · ${formatTime(match[2])}` : value;
    };
    const startDate = valueFor("eventDate");
    const endDate = valueFor("eventDateEnd");
    const scheduleMode = valueFor("dailySchedule");
    const dailySchedules = scheduleMode === "Different time by day"
      ? collectDailySchedules()
      : [];
    const dates = dailySchedules.length
      ? dailySchedules.map((schedule) =>
        schedule.dateFormatted || formatDate(schedule.date),
      ).filter(Boolean).join("\n")
      : [startDate, endDate]
        .filter(Boolean)
        .map(formatDate)
        .join(" to ");
    const recurrenceFrequency = valueFor("recurrenceFrequency");
    const recurrenceInterval = Number(valueFor("recurrenceInterval")) || 1;
    const recurrenceEndDate = valueFor("recurrenceEndDate");
    const recurrenceOccurrenceCount = valueFor("recurrenceOccurrenceCount");
    const recurrenceSummary = recurrenceFrequency && recurrenceFrequency !== "none"
      ? [
          `Every ${recurrenceInterval} ${recurrenceFrequency === "daily"
            ? recurrenceInterval === 1 ? "day" : "days"
            : recurrenceFrequency === "weekly"
              ? recurrenceInterval === 1 ? "week" : "weeks"
              : recurrenceInterval === 1 ? "month" : "months"}`,
          recurrenceEndDate ? `until ${formatDate(recurrenceEndDate)}` : "",
          recurrenceOccurrenceCount ? `${recurrenceOccurrenceCount} occurrences` : "",
        ].filter(Boolean).join(" · ")
      : "Does not repeat";
    const times = dailySchedules.length
      ? dailySchedules.map((schedule) => {
        const dateLabel = schedule.dateFormatted || formatDate(schedule.date);
        const timeRange = [schedule.timeStart, schedule.timeEnd]
          .map(formatTime)
          .filter(Boolean)
          .join(" – ");
        return [dateLabel, timeRange].filter(Boolean).join(": ");
      }).join("\n")
      : [valueFor("timeStart"), valueFor("timeEnd")]
        .map(formatTime)
        .filter(Boolean)
        .join(" – ");
    const venueNames = getSelectedVenues();
    const venueDisplay = window.createEventMultiVenue?.getVenueDisplay?.() ||
      venueNames.join(", ");
    const venueMaximum = Number(window.createEventMultiVenue?.getCapacityLimit?.());
    const expectedAttendees = valueFor("maxCapacity");
    const participationRequirement = valueFor("attendanceRequirement");
    const categories = [...form.querySelectorAll(".ce-cat-checkbox:checked")]
      .map((input) => input.value);
    const targetOrganizations = getSelectedTargetOrganizations();
    const targetDepartments = getSelectedTargetDepartments();
    const targetYears = getSelectedTargetYearLevels();
    const targetSections = Array.isArray(state.targetSections)
      ? state.targetSections.filter(Boolean)
      : [];
    const targetSectionsValue = targetSections.length
      ? targetSections.join(", ")
      : valueFor("targetSectionsMode") === "others"
        ? "None specified"
        : "All sections";
    const highlyEncouragedYears = state.attendanceHighlyEncouraged
      ? getSelectedHighlyEncouragedYearLevels()
      : [];
    const partners = (Array.isArray(state.partnerOrganizations) ? state.partnerOrganizations : [])
      .map((organization) => {
        if (typeof organization === "string") return organization;
        const name = organization?.name || organization?.id || "";
        const role = organization?.role || "Co-Organizer";
        const department = organization?.subtitle || "";
        return [name, role && `Role: ${role}`, department].filter(Boolean).join(" — ");
      })
      .filter(Boolean);
    const externalGuests = collectExternalGuests()
      .map((guest, index) => [
        `Guest ${index + 1}: ${guest.name || "N/A"}`,
        `Organization: ${guest.organization || "N/A"}`,
        `Email / contact: ${guest.email || "N/A"}`,
        `Role / topic: ${guest.role || "N/A"}`,
        `Access needs: ${guest.accessNeeds || "N/A"}`,
      ].join("\n"))
      .join("\n\n");
    const approvalStages = getSelectedApprovalStages()
      .map((stage) => stage.name || stage.reviewer || stage.id)
      .filter(Boolean)
      .join("\n");
    const selectedFaculty = state.facultyInCharge;
    const facultyRecord = selectedFaculty
      ? loadFacultyPool().find((faculty) => isSameFaculty(faculty, selectedFaculty))
      : null;
    const facultyInCharge = selectedFaculty
      ? [
        `Name: ${selectedFaculty.name || "N/A"}`,
        `Department: ${selectedFaculty.department || facultyRecord?.department || "N/A"}`,
        `Email: ${selectedFaculty.email || selectedFaculty.emailAddress ||
          facultyRecord?.email || facultyRecord?.emailAddress || "N/A"}`,
      ].join("\n")
      : "";
    const participatingFaculty = (Array.isArray(state.participatingFaculty)
      ? state.participatingFaculty
      : [])
      .map((faculty) => [
        `Name: ${faculty?.name || faculty?.fullName || "N/A"}`,
        `Department: ${faculty?.department || faculty?.departmentName || "N/A"}`,
        `Email: ${faculty?.email || faculty?.emailAddress || "N/A"}`,
      ].join("\n"))
      .join("\n\n");
    const participantDocuments = (Array.isArray(state.participantDocs)
      ? state.participantDocs
      : [])
      .map((document) => {
        if (typeof document === "string") return document.trim();
        if (!document || typeof document !== "object") return "";
        const name = document.name || document.filename || "";
        const url = document.url || document.href || document.downloadURL ||
          document.downloadUrl || document.fileUrl || "";
        return [name, url].filter(Boolean).join(" — ");
      })
      .filter(Boolean);
    const registrationStart = valueFor("registrationStart");
    const registrationEnd = valueFor("registrationEnd") ||
      valueFor("registrationDeadline");
    const registrationLimit = expectedAttendees
      ? `Uses event capacity: ${expectedAttendees} attendees`
      : "Uses event capacity; not set";
    const phone = valueFor("contactPhone");
    const posterInput = form.querySelector(
      "#eventPoster, #eventBanner, [name='eventPoster'], [name='eventBanner']",
    );
    const posterFiles = posterInput instanceof HTMLInputElement
      ? Array.from(posterInput.files || [], (file) => file.name)
      : [];
    const posterValue = posterFiles.join(", ") ||
      (posterInput instanceof HTMLInputElement ? posterInput.value.trim() : "");

    setReviewValue("reviewEventName", valueFor("eventName"), "Not provided");
    setReviewValue("reviewOrganizer", valueFor("eventOrganizer"), "N/A");
    setReviewValue("reviewEventSource", valueFor("eventSource"), "N/A");
    setReviewValue("reviewCategories", categories.join(", "), "None selected");
    setReviewValue("reviewPoster", posterValue, "Not provided");
    setReviewValue("reviewFavorite", state.addAsFavorite ? "Yes" : "No", "No");
    setReviewValue("reviewDates", dates, "N/A");
    setReviewValue("reviewRecurrence", recurrenceSummary, "Does not repeat");
    setReviewValue("reviewSchedulePattern", scheduleMode, "N/A");
    setReviewValue("reviewTimes", times, "N/A");
    setReviewValue("reviewVenue", venueDisplay, "Not selected");
    setReviewValue("reviewVenueType", valueFor("weatherContingency"), "N/A");
    setReviewValue(
      "reviewExpectedAttendees",
      expectedAttendees ? `${expectedAttendees} attendees` : "",
      "N/A",
    );
    setReviewValue(
      "reviewVenueMaximum",
      Number.isFinite(venueMaximum) && venueMaximum > 0
        ? `${venueMaximum} attendees`
        : "",
      "N/A",
    );
    setReviewValue("reviewAudience", valueFor("targetAudience"), "Not selected");
    setReviewValue(
      "reviewParticipationRequirement",
      participationRequirement
        ? `${participationRequirement[0].toUpperCase()}${participationRequirement.slice(1)}`
        : "",
      "N/A",
    );
    setReviewValue("reviewTargetOrganizations", targetOrganizations.join(", "), "All organizations");
    setReviewValue("reviewTargetDepartments", targetDepartments.join(", "), "All departments");
    setReviewValue("reviewTargetYears", targetYears.join(", "), "All year levels");
    setReviewValue(
      "reviewTargetCourses",
      valueFor("targetCourses") || "N/A (no course filter in this form)",
      "N/A (no course filter in this form)",
    );
    setReviewValue("reviewTargetSections", targetSectionsValue, "All sections");
    setReviewValue(
      "reviewHighlyEncouraged",
      state.attendanceHighlyEncouraged ? "Yes" : "No",
      "No",
    );
    setReviewValue("reviewHighlyEncouragedYears", highlyEncouragedYears.join(", "), "N/A");
    setReviewValue("reviewCollaboration", state.isCollaboration ? "Yes" : "No", "No");
    setReviewValue("reviewPartners", partners.join("\n"), "None");
    setReviewValue("reviewCollaborationNotes", valueFor("collaborationNotes"), "N/A");
    setReviewValue("reviewExternalGuests", externalGuests, "None");
    setReviewValue("reviewApprovalStages", approvalStages, "N/A");
    setReviewValue(
      "reviewRegistrationAvailability",
      registrationEnabled ? "Enabled" : "Disabled",
      "N/A",
    );
    setReviewValue("reviewRegistrationStart", formatDateTime(registrationStart), "N/A");
    setReviewValue("reviewRegistrationEnd", formatDateTime(registrationEnd), "N/A");
    setReviewValue("reviewRegistrationLimit", registrationLimit, "Uses event capacity");
    setReviewValue("reviewDescription", valueFor("description"), "Not provided");
    setReviewValue("reviewRationale", valueFor("rationale"), "Not provided");
    setReviewValue("reviewObjectives", valueFor("keyDetails"), "N/A");
    setReviewValue("reviewRequirements", valueFor("requirements"), "N/A");
    setReviewValue("reviewContactName", valueFor("contactName"), "N/A");
    setReviewValue("reviewContactEmail", valueFor("contactEmail"), "N/A");
    setReviewValue("reviewContactPhone", phone === "09" ? "" : phone, "N/A");
    setReviewValue("reviewFacultyInCharge", facultyInCharge, "N/A");
    setReviewValue("reviewParticipatingFaculty", participatingFaculty, "None");
    setReviewValue(
      "reviewAdminDocuments",
      state.adminDocuments.map((document) => document.fileName || document.name).filter(Boolean).join("\n"),
      "N/A",
    );
    setReviewValue("reviewParticipantDocuments", participantDocuments.join("\n"), "None");
  }

  function getFavoriteTemplateSnapshot() {
    const form = root.querySelector("#createEventMainForm");
    if (!form) throw new Error("The event form is unavailable.");
    collectExternalGuests();
    const formValues = {};
    Array.from(form.elements).forEach((field) => {
      if (!field.name || field.disabled || field.type === "file" ||
          field.name === "favorite" || field.name === "addAsFavoriteState") return;
      if ((field.type === "checkbox" || field.type === "radio") && !field.checked) return;
      if (Object.prototype.hasOwnProperty.call(formValues, field.name)) {
        const existing = formValues[field.name];
        formValues[field.name] = Array.isArray(existing) ? [...existing, field.value] : [existing, field.value];
      } else {
        formValues[field.name] = field.value;
      }
    });
    return {
      title: form.querySelector("#eventName")?.value.trim() || "",
      formValues,
      categories: [...state.selectedCategories],
      targetOrganizations: [...state.targetOrganizations],
      targetYearLevels: [...state.targetYearLevels],
      targetSections: [...state.targetSections],
      highlyEncouragedYearLevels: [...state.highlyEncouragedYearLevels],
      selectedApprovers: [...state.selectedApprovers],
      facultyInCharge: state.facultyInCharge ? { ...state.facultyInCharge } : null,
      participatingFaculty: state.participatingFaculty.map((faculty) => ({ ...faculty })),
      partnerOrganizations: state.partnerOrganizations.map((organization) => ({ ...organization })),
      externalGuests: state.externalGuests.map((guest) => ({ ...guest })),
    };
  }

  function setFavoriteTemplateVisual(button, isFavorite) {
    button.classList.toggle("is-active", isFavorite);
    button.setAttribute("aria-pressed", String(isFavorite));
    button.textContent = isFavorite ? "★ Added to Favorites" : "☆ Add to Favorites";
  }

  function setupEventHandlers() {
    const backStepButton = document.getElementById("btnWizardBack");
    const continueStepButton = document.getElementById("btnWizardContinue");
    let submitEventHandler = null;
    root.querySelectorAll("[data-wizard-edit-step]").forEach((button) => {
      button.addEventListener("click", () => {
        const step = Number(button.dataset.wizardEditStep);
        if (!Number.isInteger(step) || step < 1 || step > 5) return;
        state.activeWizardStep = step;
        updateWizardStepView();
        root.querySelector(`[data-wizard-step="${step}"]`)?.focus();
      });
    });
    backStepButton?.addEventListener("click", () => {
      if (state.activeWizardStep <= 1) return;
      state.activeWizardStep -= 1;
      updateWizardStepView();
      root.querySelector(`[data-wizard-step="${state.activeWizardStep}"]`)?.focus();
    });
    continueStepButton?.addEventListener("click", async () => {
      if (state.activeWizardStep === 6) {
        if (typeof submitEventHandler !== "function") {
          console.error("[CreateEvent] Step 6 submission stopped: submission handler is unavailable.");
          showToast("Couldn't start event submission. Please refresh and try again.");
          return;
        }
        void submitEventHandler();
        return;
      }
      if (state.activeWizardStep === 2) {
        const holidayCheck = await checkCurrentDateHolidayNotice();
        if (holidayCheck.unavailable || holidayCheck.conflicts.length > 0) {
          showToast(holidayCheck.message);
          return;
        }
      }
      if (!validateForm(state.activeWizardStep)) {
        console.warn("[CreateEvent] Wizard navigation stopped by validation.", {
          step: state.activeWizardStep,
        });
        showToast("Complete the required fields in this step before continuing.");
        return;
      }
      state.activeWizardStep += 1;
      updateWizardStepView();
      root.querySelector(`[data-wizard-step="${state.activeWizardStep}"]`)?.focus();
    });
    updateWizardStepView();

    const favoriteTemplateButton = document.getElementById("btnFavoriteTemplate");
    favoriteTemplateButton?.addEventListener("click", () => {
      const ownerId = getEffectiveUid();
      if (!ownerId) {
        showToast("Could not identify your organizer account. Please sign in again.");
        return;
      }

      try {
        const key = `recovibeFavoriteEventTemplates_${ownerId}`;
        const storedValue = localStorage.getItem(key);
        const templates = storedValue ? JSON.parse(storedValue) : [];
        if (!Array.isArray(templates)) {
          throw new Error("Saved event favorites are not in a valid format.");
        }

        const snapshot = getFavoriteTemplateSnapshot();
        const fingerprint = JSON.stringify(snapshot);
        const matchingIndex = templates.findIndex((template) => template?.fingerprint === fingerprint);
        if (matchingIndex >= 0) {
          if (state.favoriteTemplateFingerprint !== fingerprint) {
            state.favoriteTemplateFingerprint = fingerprint;
            setFavoriteTemplateVisual(favoriteTemplateButton, true);
            showToast("This event template is already in Favorites.");
            return;
          }
          templates.splice(matchingIndex, 1);
          localStorage.setItem(key, JSON.stringify(templates));
          state.favoriteTemplateFingerprint = "";
          setFavoriteTemplateVisual(favoriteTemplateButton, false);
          showToast("Event template removed from Favorites.");
          return;
        }

        templates.push({
          fingerprint,
          title: snapshot.title || "Untitled Event",
          categories: [...state.selectedCategories],
          savedAt: new Date().toISOString(),
          configuration: snapshot,
        });
        localStorage.setItem(key, JSON.stringify(templates));
        state.favoriteTemplateFingerprint = fingerprint;
        setFavoriteTemplateVisual(favoriteTemplateButton, true);
        showToast("Event template added to Favorites.");
      } catch (error) {
        console.error("Could not update favorite event templates:", error);
        showToast("Could not update Favorites in this browser. Check storage availability and try again.");
      }
    });

    if (!favoriteTemplateDirtyHandlerBound) {
      const clearTemplateFavoriteState = () => {
        const button = document.getElementById("btnFavoriteTemplate");
        if (button && state.favoriteTemplateFingerprint) {
          state.favoriteTemplateFingerprint = "";
          setFavoriteTemplateVisual(button, false);
        }
      };
      root.addEventListener("input", clearTemplateFavoriteState);
      root.addEventListener("change", clearTemplateFavoriteState);
      favoriteTemplateDirtyHandlerBound = true;
    }

    if (!saveDraftHandlerBound) {
      root.addEventListener("click", async (event) => {
        if (!(event.target instanceof Element)) return;
        const saveDraftButton = event.target.closest("#btnSaveDraft");
        if (!saveDraftButton ||
            !root.contains(saveDraftButton) ||
            saveDraftButton.dataset.draftSaveHandlerBound === "true") return;

        event.preventDefault();
        if (saveDraftButton.disabled || draftConfirmationOpen) return;
        if (state.isActionBusy) {
          showToast("Another event action is in progress. Please wait.");
          return;
        }

        const form = root.querySelector("#createEventMainForm");
        const nameInput = form?.querySelector("#eventName");
        const nameVal = nameInput?.value.trim() || "";
        if (!nameVal) {
          showToast("Please enter an event name before saving as a draft.");
          nameInput?.focus();
          return;
        }

        const modal = document.getElementById("ceConfirmModal");
        if (!modal) {
          showToast("Draft confirmation is unavailable. Please reload and try again.");
          return;
        }
        if (!modal.hidden) return;

        draftConfirmationOpen = true;
        try {
          showConfirmModal({
            title: "Save as Draft?",
            text: "Save this event as a draft? You can return and continue editing it at any time.",
            confirmText: "Save as Draft",
            cancelText: "Cancel",
            onCancel: () => {
              draftConfirmationOpen = false;
            },
            onConfirm: async () => {
              if (state.isActionBusy) return;
              state.isActionBusy = true;
              setRequestBusy(saveDraftButton, true, "Save as Draft");
              try {
                const savedDraft = await saveDraftWithFallback();
                const savedDraftId = savedDraft.draftId;
                state.dirty = false;
                draftConfirmationOpen = false;
                if (!savedDraftId) {
                  showToast("Draft saved to Firestore, but it couldn't be synced to your Drafts list.");
                  return;
                }
                try {
                  sessionStorage.setItem("recovibeEventNotice", "Draft saved.");
                } catch (storageError) {
                  console.warn("Could not save the draft success notice:", storageError);
                }
                location.href = `${redirectListUrl}?draft=${encodeURIComponent(savedDraftId)}`;
              } catch (error) {
                console.error("Could not save event draft:", getDraftErrorDetails(error));
                showServerFieldErrors(error);
                showToast(getFriendlyFunctionError(error, "Couldn't save your draft. Please try again."));
              } finally {
                state.isActionBusy = false;
                setRequestBusy(saveDraftButton, false, "Save as Draft");
              }
            },
          });
        } catch (error) {
          draftConfirmationOpen = false;
          console.error("Could not open draft confirmation:", error);
          showToast("Couldn't start saving your draft. Please try again.");
        }
      });
      saveDraftHandlerBound = true;
    }

    // Bind submission before the other form helpers so their setup cannot leave
    // the primary action without a click handler.
    const btnSubmit = document.getElementById("btnSubmitApproval");
    if (btnSubmit) {
      submitEventHandler = async () => {
        try {
          if (state.isActionBusy) {
            console.warn("[CreateEvent] Submission stopped: another event action is already in progress.");
            showToast("An event action is already in progress. Please wait.");
            return;
          }
          if (!document.getElementById("createEventMainForm")) {
            console.error("[CreateEvent] Submission stopped: #createEventMainForm was not found.");
            showToast("The event form is unavailable. Please refresh and try again.");
            return;
          }
          const holidayCheck = await checkCurrentDateHolidayNotice();
          if (holidayCheck.unavailable || holidayCheck.conflicts.length > 0) {
            showToast(holidayCheck.message);
            return;
          }
          if (!validateForm()) {
            console.warn("[CreateEvent] Submission stopped by form validation.");
            const message = "Please resolve all marked errors before submitting.";
            showToast(message);
            alert(message);
            return;
          }

          showConfirmModal({
            title: "Submit Event?",
            text: "Your event will be saved as pending. Administrators will receive a proposal notification; reviewers won't be notified by this action.",
            confirmText: "Save Pending Event",
            cancelText: "No",
            checkboxText: "I confirm the details are accurate and ready to save.",
            isSubmittingRef: () => state.isActionBusy,
            onConfirm: async (closeModal) => {
              const confirmationCheckbox = document.getElementById("confirmModalCheckbox");
              if (!confirmationCheckbox?.checked) {
                console.warn("[CreateEvent] Submission stopped: confirmation checkbox is not checked.");
                alert("Please confirm that the event details are accurate before submitting.");
                confirmationCheckbox?.focus();
                return;
              }
              const holidayCheck = await checkCurrentDateHolidayNotice();
              if (holidayCheck.unavailable || holidayCheck.conflicts.length > 0) {
                closeModal();
                showToast(holidayCheck.message);
                return;
              }
              if (state.isActionBusy) {
                console.warn("[CreateEvent] Submission stopped: another event action is already in progress.");
                return;
              }
              state.isActionBusy = true;
              const confirmButton = document.getElementById("confirmModalPrimaryBtn");
              const confirmButtonText = confirmButton?.textContent || "";
              if (confirmButton) {
                confirmButton.textContent = requireApproval ? "Submitting…" : "Publishing…";
                confirmButton.setAttribute("aria-busy", "true");
              }
              const submitButtonText = btnSubmit.textContent;
              btnSubmit.disabled = true;
              btnSubmit.setAttribute("aria-busy", "true");
              let submissionStage = "form validation";
              let documentUploadStarted = false;
              try {
                if (!validateForm()) {
                  closeModal();
                  const message = "Please resolve all marked errors before submitting.";
                  showToast(message);
                  alert(message);
                  return;
                }
                submissionStage = "checking Firestore configuration";
                if (!db || !isFirebaseConfigured) {
                  throw new Error("Event submission is currently unavailable. Please try again later.");
                }

                submissionStage = "checking signed-in user";
                const organizerUid = auth?.currentUser?.uid;
                if (!organizerUid) {
                  throw new Error("Sign in again before submitting your event.");
                }
                submissionStage = "verifying organizer organization";
                const organizerOrganizationCode = isOrganizerPage
                  ? await getOrganizerOrganizationCode(organizerUid)
                  : "";
                const teacherOrganizationCode = isOrganizerPage
                  ? ""
                  : getTeacherOrganizationCode(organizerUid);
                const eventOrganizationCode =
                  organizerOrganizationCode || teacherOrganizationCode;
                if (isOrganizerPage) {
                  applyApprovalStagesForOrganization(organizerOrganizationCode);
                  if (!validateForm()) {
                    throw new Error("The organization approval stages changed. Review the selected approvers and try again.");
                  }
                }

                reserveAutoApprovalEnabled =
                  readReserveAutoApprovalPreference(reserveAutoApprovalEnabled);

                submissionStage = "building Firestore event";
                const formPayload = serializeEvent("pending");
                const submittedAt = new Date().toISOString();
                const eventPayload = sanitizeRtdbValue({
                  ...formPayload,
                  status: "pending",
                  organizerUid,
                  organizerId: organizerUid,
                  createdBy: organizerUid,
                  createdByRole: currentRole === "Event Organizer" ? "event_organizer" : "teacher",
                  creatorRole: currentRole,
                  ...(eventOrganizationCode
                    ? {
                        organizationCode: eventOrganizationCode,
                        organizerOrganization: eventOrganizationCode,
                        orgCode: eventOrganizationCode,
                        orgId: eventOrganizationCode,
                        organization: eventOrganizationCode,
                        organizationName: eventOrganizationCode,
                        organizerOrg: eventOrganizationCode,
                        approvalStatus: "pending",
                      }
                    : {}),
                  startAt: `${formPayload.date || ""} ${formPayload.timeStart || ""}`.trim(),
                  endAt: `${formPayload.dateEnd || formPayload.date || ""} ${formPayload.timeEnd || ""}`.trim(),
                  approvers: [...formPayload.approvers],
                  ...(isOrganizerPage && (state.submissionEventId || urlParams.get("resubmit"))
                    ? { resubmissionOf: state.submissionEventId || urlParams.get("resubmit") }
                    : {}),
                });
                eventPayload.createdAt = serverTimestamp();
                eventPayload.updatedAt = serverTimestamp();

                submissionStage = "uploading supporting documents";
                proposalDocumentUploader?.setUploading(true);
                participantDocumentUploader?.setUploading(true);
                documentUploadStarted = true;
                const { payload: firestorePayload, uploadedRefs } =
                  await uploadEventAttachments(eventPayload, organizerUid);
                submissionStage = "writing event to Firestore";
                let eventId = formPayload.id;
                try {
                  const existingEventId = state.editingEventId || state.submissionEventId;
                  if (existingEventId) {
                    eventId = existingEventId;
                    delete firestorePayload.createdAt;
                    await updateDoc(doc(db, "events", eventId), firestorePayload);
                  } else {
                    const createdEvent = await addDoc(collection(db, "events"), firestorePayload);
                    eventId = createdEvent.id;
                  }
                } catch (writeError) {
                  const cleanupResults = await Promise.allSettled(
                    uploadedRefs.map((objectRef) => deleteObject(objectRef)),
                  );
                  cleanupResults.forEach((result) => {
                    if (result.status === "rejected") {
                      console.error("[CreateEvent] Could not clean up an uploaded Storage file:", {
                        code: result.reason?.code || "unknown",
                        message: result.reason?.message || String(result.reason),
                      });
                    }
                  });
                  throw writeError;
                }
                state.adminDocuments = Array.isArray(firestorePayload.adminDocuments)
                  ? firestorePayload.adminDocuments
                  : [];
                state.participantDocs = Array.isArray(firestorePayload.participantDocuments)
                  ? firestorePayload.participantDocuments
                  : [];
                proposalDocumentUploader?.setDocuments(state.adminDocuments);
                participantDocumentUploader?.setDocuments(state.participantDocs);
                const localEvent = sanitizeRtdbValue({
                  ...firestorePayload,
                  id: eventId,
                  eventId,
                  organizerUid,
                  organizerId: organizerUid,
                  createdBy: organizerUid,
                  createdByRole: currentRole === "Event Organizer" ? "event_organizer" : "teacher",
                  creatorRole: currentRole,
                  startAt: `${formPayload.date || ""} ${formPayload.timeStart || ""}`.trim(),
                  endAt: `${formPayload.dateEnd || formPayload.date || ""} ${formPayload.timeEnd || ""}`.trim(),
                  status: "pending",
                  createdAt: submittedAt,
                  updatedAt: submittedAt,
                });
                const localSaveSucceeded = writeEventToLocalStorage(localEvent);
                if (!localSaveSucceeded) {
                  console.error(`Could not save event ${eventId} to localStorage key ${storageKeyEvents}.`);
                }
                state.dirty = false;
                const successNotice = "Your event was saved with pending status. The reviewer approval chain was not created; administrators will receive a proposal notification.";
                submissionStage = "redirecting after successful Firestore write";
                closeModal();
                try {
                  sessionStorage.setItem("recovibeEventNotice", successNotice);
                } catch (storageError) {
                  console.warn("Could not save the event submission notice:", storageError);
                }
                showToast(successNotice);
                if (state.addAsFavorite) {
                  await handlePostSaveFavorite(localEvent);
                }
                window.setTimeout(() => {
                  window.location.href = `${redirectListUrl}?new=${encodeURIComponent(eventId)}`;
                }, 1000);
              } catch (error) {
                if (documentUploadStarted) {
                  proposalDocumentUploader?.setUploadError(error?.message || "Upload failed. Please try again.");
                  participantDocumentUploader?.setUploading(false);
                }
                console.error(error);
                console.error("Full error details:", error);
                console.error("Submission failure details:", {
                  stage: submissionStage,
                  code: error?.code || null,
                  message: error?.message || String(error),
                  details: error?.details || null,
                  stack: error?.stack || null,
                });
                const hasFieldErrors = showServerFieldErrors(error);
                const message = error?.code === "permission-denied"
                  ? submissionStage === "verifying organizer organization"
                    ? "Your organizer profile could not be verified. Contact an administrator."
                    : "Your event could not be submitted. Check your account access and try again."
                  : submissionStage === "verifying organizer organization"
                    ? safeUserFacingErrorMessage(error?.message) || "Could not verify your organizer profile."
                  : getFriendlyFunctionError(
                    error,
                    hasFieldErrors
                      ? "Please correct the highlighted fields and try again."
                      : "Couldn't save your event. Your form is still here; please try again.",
                  );
                showToast(message);
              } finally {
                state.isActionBusy = false;
                if (confirmButton) {
                  confirmButton.removeAttribute("aria-busy");
                  if (!document.getElementById("ceConfirmModal")?.hidden) {
                    confirmButton.textContent = confirmButtonText;
                  }
                }
                btnSubmit.disabled = false;
                btnSubmit.removeAttribute("aria-busy");
                btnSubmit.textContent = submitButtonText;
              }
            },
          });
        } catch (error) {
          console.error("Could not start event submission:", error);
          alert(safeUserFacingErrorMessage(error?.message || String(error)) || "Could not submit the event.");
        }
      };
      btnSubmit.addEventListener("click", submitEventHandler);
    } else if (root.querySelector("#createEventMainForm")) {
      console.error("Submit button #btnSubmitApproval was not rendered.");
    }

    // Mode switch listeners
    root.querySelectorAll(".ce-mode-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        handleModeSwitch(btn.dataset.mode);
      });
    });

    // Dismiss banner
    const btnDismiss = document.getElementById("btnDismissBanner");
    if (btnDismiss) {
      btnDismiss.addEventListener("click", () => {
        state.isCopied = false;
        state.copiedFrom = null;
        state.highlightedFields.clear();
        const banner = document.querySelector(".ce-copied-banner");
        if (banner) banner.remove();
        root.querySelectorAll(".is-copied-highlight").forEach((el) => el.classList.remove("is-copied-highlight"));
      });
    }

    // Existing events view listeners
    attachExistingViewListeners();

    // Add as Favorite toggle button in Create New Event form
    const btnAddFav = document.getElementById("btnAddAsFavorite");
    if (btnAddFav) {
      btnAddFav.addEventListener("click", () => {
        state.addAsFavorite = !state.addAsFavorite;
        state.dirty = true;
        const favoriteInput = document.getElementById("addAsFavoriteState");
        if (favoriteInput) favoriteInput.value = String(state.addAsFavorite);
        btnAddFav.classList.toggle("is-active", state.addAsFavorite);
        btnAddFav.setAttribute("aria-pressed", String(state.addAsFavorite));
        btnAddFav.textContent = state.addAsFavorite ? "★ Favorite after publish" : "☆ Favorite after publish";
      });
    }

    // Dismiss active confirmation on Escape key
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && state.activeConfirm) {
        e.preventDefault();
        closeActiveConfirmation();
      }
    });

    // Input change and dirty marking
    [
      "eventName",
      "eventSource",
      "targetYear",
      "eventDate",
      "eventDateEnd",
      "recurrenceFrequency",
      "recurrenceInterval",
      "recurrenceEndDate",
      "recurrenceOccurrenceCount",
      "dailySchedule",
      "timeStart",
      "timeEnd",
      "venue",
      "customVenueName",
      "customVenueAddress",
      "onlineMeetingLink",
      "maxCapacity",
      "registrationStart",
      "registrationEnd",
      "registrationDeadline",
      "weatherContingency",
      "description",
      "rationale",
      "keyDetails",
      "requirements",
      "contactName",
      "contactEmail",
      "contactPhone",
    ].forEach((id) => {
      const el = document.getElementById(id);
      if (el) {
        const handler = (event) => {
          const isInsidePupVenue = document.getElementById("venue")?.value.toLowerCase().includes("inside pup");
          if (id === "customVenueAddress" && isInsidePupVenue) {
            el.value = el.value.replace(/\D/g, "").slice(0, 3);
          }
          state.dirty = true;
          clearFieldError(id);
          removeHighlight(id);
          updateAllReadinessChecks();
          updateLivePreview();
          if (id === "description") updateDescCounter();
          if (id === "rationale") updateRationaleCounter();
          if (id === "venue" || id === "maxCapacity" || id === "customVenueName" || id === "customVenueAddress" || id === "onlineMeetingLink") checkVenueCapacityHint();
          if (id === "venue" && event.type === "change") syncVenueAssignedApprover();
          if (id === "eventName") checkDuplicateNameWarning();
          if (id === "eventDate") {
            const dEnd = document.getElementById("eventDateEnd");
            const recurrenceEnd = document.getElementById("recurrenceEndDate");
            if (dEnd) {
              dEnd.min = el.value;
              dEnd.max = getManilaDateInfo().maxDateStr;
              if (dEnd.value && dEnd.value < el.value) {
                dEnd.value = el.value;
              }
            }
            if (recurrenceEnd) recurrenceEnd.min = el.value;
            updateDailyScheduleAvailability();
            if (document.getElementById("dailySchedule")?.value === "Different time by day") {
              renderDailyScheduleRows();
            }
            void checkDateHolidayNotice();
          }
          if (id === "eventDateEnd") {
            updateDailyScheduleAvailability();
            if (document.getElementById("dailySchedule")?.value === "Different time by day") {
              renderDailyScheduleRows();
            }
            void checkDateHolidayNotice();
          }
          if (id === "dailySchedule") {
            handleDailyScheduleToggle();
            void checkDateHolidayNotice();
          }
        };
        el.addEventListener("input", handler);
        el.addEventListener("change", handler);
      }
    });

    const capacityInput = document.getElementById("maxCapacity");
    if (capacityInput) {
      const validateCapacityField = () => {
        if (!capacityInput.value.trim()) {
          clearFieldError("maxCapacity");
          updateAllReadinessChecks();
          return;
        }
        const selectedVenueNames = getSelectedVenues();
        const selectedVenueRecords = selectedVenueNames
          .map((name) => VENUES_FLAT_MAP[name])
          .filter(Boolean);
        const venueValue = document.getElementById("venue")?.value || selectedVenueNames[0] || "";
        const maxVenueLimit = selectedVenueCapacityLimit(
          selectedVenueNames,
          selectedVenueRecords,
          VENUES_FLAT_MAP[venueValue]?.maxCapacity,
        );
        const message = getCapacityValidationError(
          capacityInput.value,
          maxVenueLimit,
          selectedVenueNames,
        );
        if (message) setFieldError("maxCapacity", message);
        else clearFieldError("maxCapacity");
        updateAllReadinessChecks();
      };
      capacityInput.addEventListener("blur", validateCapacityField);
      capacityInput.addEventListener("change", validateCapacityField);
    }

    ["timeStart", "timeEnd"].forEach((id) => {
      document.getElementById(id)?.addEventListener("blur", () => updateAllReadinessChecks());
    });
    void checkDateHolidayNotice();

    // Date Auto-Follow for Registration Start & End
    const dateInput = document.getElementById("eventDate");
    const regStartInput = document.getElementById("registrationStart");
    const regEndInput = document.getElementById("registrationEnd");
    const deadlineInput = document.getElementById("registrationDeadline");
    const registrationTouchedFields = new Set();
    const refreshRegistrationWindowErrors = (fieldToTouch = "") => {
      if (fieldToTouch) registrationTouchedFields.add(fieldToTouch);
      const errors = getRegistrationWindowErrors(registrationTouchedFields);
      ["registrationStart", "registrationEnd"].forEach((id) => {
        clearFieldError(id);
        if (errors[id]) setFieldError(id, errors[id]);
      });
    };

    function syncDeadlineWithEnd() {
      if (regEndInput && deadlineInput) {
        deadlineInput.value = regEndInput.value;
      }
    }

    if (dateInput && regEndInput) {
      dateInput.addEventListener("change", () => {
        syncRegistrationDeadlineWithEventStart();
      });

      document.getElementById("timeStart")?.addEventListener("input", () => {
        syncRegistrationDeadlineWithEventStart();
      });
      const eventStartTimeInput = document.getElementById("timeStart");
      [dateInput, eventStartTimeInput].filter(Boolean).forEach((input) => {
        ["input", "change"].forEach((eventName) => {
          input.addEventListener(eventName, () => refreshRegistrationWindowErrors());
        });
      });

      regEndInput.addEventListener("input", () => {
        state.deadlineManuallyEdited = true;
        syncDeadlineWithEnd();
      });
      ["input", "change"].forEach((eventName) => {
        regEndInput.addEventListener(eventName, () =>
          refreshRegistrationWindowErrors(),
        );
        regStartInput?.addEventListener(eventName, () =>
          refreshRegistrationWindowErrors(),
        );
      });
      regEndInput.addEventListener("blur", () =>
        refreshRegistrationWindowErrors("registrationEnd"),
      );
      regStartInput?.addEventListener("blur", () =>
        refreshRegistrationWindowErrors("registrationStart"),
      );
      document.getElementById("dailyScheduleList")?.addEventListener(
        "input",
        () => refreshRegistrationWindowErrors(),
      );
      document.getElementById("dailyScheduleList")?.addEventListener(
        "change",
        () => refreshRegistrationWindowErrors(),
      );

      if (regStartInput) {
        regStartInput.addEventListener("input", () => {
          if (regEndInput) regEndInput.min = regStartInput.value || getManilaDateTimeString();
          updateAllReadinessChecks();
          updateLivePreview();
        });
      }

      const btnResetDeadline = document.getElementById("btnResetAutoDeadline");
      if (btnResetDeadline) {
        btnResetDeadline.addEventListener("click", () => {
          const dVal = dateInput.value || getDefaultEventDate(getManilaDateInfo().todayStr);
          const eventStartTime = getEventStartTimeValue();
          const autoEnd = calculateAutoRegistrationEnd(dVal, eventStartTime);
          regEndInput.max = calculateMaxRegistrationEnd(dVal, eventStartTime);
          regEndInput.value = autoEnd;
          syncDeadlineWithEnd();
          state.deadlineManuallyEdited = false;
          clearFieldError("registrationEnd");
          clearFieldError("registrationDeadline");
          regEndInput.dispatchEvent(new Event("input", { bubbles: true }));
          regEndInput.dispatchEvent(new Event("change", { bubbles: true }));
          state.deadlineManuallyEdited = false;
          showToast("Registration end reset to the event start time.");
        });
      }
    }

    // Set up Input Rules Helpers
    setupCategoryDropdown();
    setupRoomNumberInput();
    handleDailyScheduleToggle();
    setupFacultyChipsInput();
    setupFacultyInChargeInput();
    setupCustomTimepickers();
    setupContactPhoneInput();
    setupBulletTextarea("keyDetails");
    setupBulletTextarea("requirements");
    setupNoNumbersInput("contactName", "contactNameNoNumbersHint");
    setupNoNumbersInput("facultySearchInput", "facultyNoNumbersHint");
    setupAudienceAndCollaboration();
    setupApproverChain();
    renderAdminDocuments();

    // Cancel Button with Confirmation Modal
    const btnCancel = document.getElementById("btnCancelEvent");
    if (btnCancel) {
      btnCancel.addEventListener("click", () => {
        showConfirmModal({
          title: "Cancel Event Creation?",
          text: "Are you sure you want to cancel? Any unsaved changes will be discarded.",
          confirmText: "Yes, Discard",
          cancelText: "Keep Editing",
          onConfirm: () => {
            location.href = redirectListUrl;
          },
        });
      });
    }

    // Save as Draft Button with Confirmation Modal
    const btnSaveDraft = document.getElementById("btnSaveDraft");
    if (btnSaveDraft) {
      btnSaveDraft.dataset.draftSaveHandlerBound = "true";
      btnSaveDraft.addEventListener("click", (event) => {
        event.preventDefault();
        if (draftConfirmationOpen) return;
        if (state.isActionBusy) {
          showToast("Another event action is in progress. Please wait.");
          return;
        }
        const form = document.getElementById("createEventMainForm");
        const nameVal = form?.eventName?.value.trim() || "";
        if (!nameVal) {
          showToast("Please enter an event name before saving as a draft.");
          form?.eventName?.focus();
          return;
        }

        const modal = document.getElementById("ceConfirmModal");
        if (!modal) {
          showToast("Draft confirmation is unavailable. Please reload and try again.");
          return;
        }
        if (!modal.hidden) return;

        draftConfirmationOpen = true;
        showConfirmModal({
          title: "Save as Draft?",
          text: "Save this event as a draft? You can return and continue editing it at any time.",
          confirmText: "Save as Draft",
          cancelText: "Cancel",
          onCancel: () => {
            draftConfirmationOpen = false;
          },
          onConfirm: async () => {
            if (state.isActionBusy) return;
            state.isActionBusy = true;
            setRequestBusy(btnSaveDraft, true, "Save as Draft");
            try {
              const savedDraft = await saveDraftWithFallback();
              const savedDraftId = savedDraft.draftId;
              state.dirty = false;
              draftConfirmationOpen = false;
              if (!savedDraftId) {
                showToast("Draft saved to Firestore, but it couldn't be synced to your Drafts list.");
                return;
              }
              try {
                sessionStorage.setItem("recovibeEventNotice", "Draft saved.");
              } catch (storageError) {
                console.warn("Could not save the draft success notice:", storageError);
              }
              location.href = `${redirectListUrl}?draft=${encodeURIComponent(savedDraftId)}`;
            } catch (error) {
              console.error("Could not save event draft:", getDraftErrorDetails(error));
              showServerFieldErrors(error);
              showToast(getFriendlyFunctionError(error, "Couldn't save your draft. Please try again."));
            } finally {
              state.isActionBusy = false;
              setRequestBusy(btnSaveDraft, false, "Save as Draft");
            }
          },
        });
      });
    }

    // Keep in sync with the other role's create event page.
    window.addEventListener("beforeunload", (e) => {
      if (state.dirty) {
        e.preventDefault();
        e.returnValue = "You have unsaved changes. Would you like to save as a draft before leaving?";
        return e.returnValue;
      }
    });

    document.addEventListener("click", (e) => {
      const link = e.target.closest("a[href]");
      if (!link) return;
      const href = link.getAttribute("href");
      if (!href || href.startsWith("#") || href.startsWith("javascript:") || href.startsWith("mailto:") || href.startsWith("tel:")) return;
      if (link.dataset.rvLogoutConfirmed === "true") {
        state.dirty = false;
        const leaveModal = document.getElementById("ceConfirmModal");
        if (
          leaveModal &&
          !leaveModal.hidden &&
          leaveModal.querySelector("#confirmModalTitle")?.textContent.trim() === "Unsaved Changes"
        ) {
          leaveModal.querySelector("#confirmModalCancelBtn")?.click();
        }
        return;
      }
      if (state.dirty && !state.isActionBusy) {
        e.preventDefault();
        const form = document.getElementById("createEventMainForm");
        const nameVal = form?.eventName?.value.trim() || "";
        showConfirmModal({
          title: "Unsaved Changes",
          text: "You have unsaved changes on this event. Would you like to save this as a draft before leaving?",
          confirmText: nameVal.length >= 3 ? "Save as Draft" : "Discard",
          cancelText: "Keep Editing",
          onConfirm: async () => {
            if (nameVal.length >= 3) {
              try {
                const savedDraft = await saveDraftWithFallback();
                if (savedDraft.draftId) {
                  sessionStorage.setItem("recovibeEventNotice", "Draft saved.");
                }
              } catch (err) {
                console.error("Could not save draft before leaving:", getDraftErrorDetails(err));
              }
            }
            state.dirty = false;
            location.href = href;
          },
        });
      }
    });
  }

  function getFormApprovalStageOptions() {
    return systemApprovalStages.map((stage) => ({
      ...stage,
      key: stage.id,
      name: String(stage.name || "Approval stage")
        .replace(/Property Cuspdian/gi, "Property Custodian"),
      reviewer: String(stage.reviewerName || stage.reviewer || stage.name || "")
        .replace(/Property Cuspdian/gi, "Property Custodian"),
      reviewerName: String(stage.reviewerName || stage.reviewer || ""),
      required: stage.required === true,
    }));
  }

  function formatApprovalStageDisplayTitle(value) {
    const title = String(value || "").trim();
    if (!title || /^(submitted|finish)$/i.test(title) || /(?:^|\s)review$/i.test(title)) {
      return title;
    }
    return `${title} Review`;
  }

  function getSelectedApprovalStages() {
    const selected = new Set((state.selectedApprovers || []).map(String));
    return getFormApprovalStageOptions().filter((stage) =>
      !stage.notApplicable && (
        isFormApprovalStageRequired(stage) ||
        selected.has(stage.id) ||
        selected.has(stage.name) ||
        selected.has(stage.key)
      ),
    );
  }

  function isSirAbelidaApprovalStage(stage) {
    const identities = [
      stage.id,
      stage.key,
      stage.name,
      stage.reviewer,
      stage.reviewerName,
      ...(Array.isArray(stage.aliases) ? stage.aliases : []),
    ];
    return identities.some((value) => {
      const normalized = String(value || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
      return normalized.includes("abelida") ||
        ["labhead", "laboratoryhead", "propertycustodian", "administrativeofficer"]
          .some((alias) => normalized.includes(alias));
    });
  }

  function isFormApprovalStageRequired(stage) {
    return stage.required === true &&
      (reserveAutoApprovalEnabled || !isSirAbelidaApprovalStage(stage));
  }

  function syncVenueAssignedApprover() {
    const stage = getFormApprovalStageOptions().find(isSirAbelidaApprovalStage);
    if (!stage || stage.notApplicable) return;

    const selected = new Set((state.selectedApprovers || []).map(String));
    const hasSelectedVenue = getSelectedVenues().length > 0;
    if (reserveAutoApprovalEnabled && hasSelectedVenue) {
      selected.add(stage.id);
    } else if (reserveAutoApprovalEnabled && !hasSelectedVenue && !stage.required) {
      selected.delete(stage.id);
    }
    state.selectedApprovers = [...selected];
    renderApprovers();
  }

  function getApprovalStepsValidationError() {
    const selectedStages = getSelectedApprovalStages();
    const selectedIds = selectedStages.map((stage) => stage.id);
    const configuredIds = systemApprovalStages
      .filter((stage) => selectedIds.includes(stage.id))
      .map((stage) => stage.id);
    if (!selectedIds.length) return "At least one approver step must remain selected.";
    if (selectedIds.some((stageId, index) => stageId !== configuredIds[index])) {
      return "Approval steps must follow the configured stage order.";
    }
    return "";
  }

  function getApprovalStepsForSubmission() {
    const approvalSteps = getSelectedApprovalStages().map((stage) => stage.id);
    const error = getApprovalStepsValidationError();
    if (error || approvalSteps.length !== getSelectedApprovalStages().length) {
      throw new Error(error || "The approval chain contains an invalid stage.");
    }
    return approvalSteps;
  }

  function renderApprovers() {
    const list = document.getElementById("approverList");
    const countText = document.getElementById("approverCountText");
    const hintText = document.getElementById("approverHintText");
    const errEl = document.getElementById("error-approvers");
    if (!list) return;

    const stages = getFormApprovalStageOptions();
    const hasSelectedVenue = getSelectedVenues().length > 0;
    stages.forEach((stage) => {
      if (isFormApprovalStageRequired(stage) && !state.selectedApprovers.includes(stage.id)) {
        state.selectedApprovers.push(stage.id);
      }
    });

    function updateStepTags() {
      const checkedIds = stages
        .filter((stage) => {
          if (stage.notApplicable) return false;
          if (
            isFormApprovalStageRequired(stage) ||
            (reserveAutoApprovalEnabled && hasSelectedVenue && isSirAbelidaApprovalStage(stage))
          ) return true;
          const input = document.getElementById(`approver-${stage.id}`);
          return input
            ? input.checked
            : state.selectedApprovers.includes(stage.id) ||
              state.selectedApprovers.includes(stage.name) ||
              state.selectedApprovers.includes(stage.key);
        })
        .map((stage) => stage.id);
      state.selectedApprovers = checkedIds;

      let currentStep = 1;
      stages.forEach((stage) => {
        const tag = document.getElementById(`stepTag-${stage.id}`);
        const item = document.getElementById(`approverItem-${stage.id}`);
        const isChecked = checkedIds.includes(stage.id);
        if (tag) {
          if (stage.notApplicable) {
            tag.textContent = "Not required";
            tag.classList.add("is-skipped");
          } else if (isChecked) {
            tag.textContent = `Step ${currentStep}`;
            tag.classList.remove("is-skipped");
            currentStep += 1;
          } else {
            tag.textContent = "Skipped";
            tag.classList.add("is-skipped");
          }
        }
        if (item) {
          item.classList.toggle("is-selected", isChecked);
        }
      });

      if (countText) {
        countText.textContent = `${checkedIds.length} approver${checkedIds.length === 1 ? "" : "s"} selected`;
      }
      if (hintText) {
        hintText.textContent = `Approvals run sequentially in ${checkedIds.length} steps. Unticked optional approvers are skipped and the rest are numbered by position.`;
      }

      if (errEl) {
        if (checkedIds.length === 0) {
          errEl.hidden = false;
          errEl.textContent = "At least one approver must be selected.";
        } else {
          errEl.hidden = true;
          errEl.textContent = "";
        }
      }
    }

    list.innerHTML = stages
      .map((stage) => {
        const isNotApplicable = Boolean(stage.notApplicable);
        const isVenueAssigned = reserveAutoApprovalEnabled &&
          hasSelectedVenue &&
          isSirAbelidaApprovalStage(stage);
        const isStageRequired = isFormApprovalStageRequired(stage);
        const isPreChecked = !isNotApplicable && (isStageRequired ||
          isVenueAssigned ||
          state.selectedApprovers.includes(stage.id) ||
          state.selectedApprovers.includes(stage.name) ||
          state.selectedApprovers.includes(stage.key));
        const isLocked = Boolean(isStageRequired || isNotApplicable || isVenueAssigned);
        const reviewerExtra = stage.reviewer && stage.reviewer.trim() !== stage.name.trim()
          ? `<span style="font-size:12px;color:#6b7280;margin-left:6px;font-weight:normal;">(${escapeHTML(stage.reviewer)})</span>`
          : "";

        return `
          <div class="ce-approver-item ${isPreChecked ? "is-selected" : ""} ${isLocked ? "is-disabled" : ""} ${isNotApplicable ? "is-not-applicable" : ""}" id="approverItem-${stage.id}">
            <div class="ce-approver-col-left">
              <span class="ce-step-tag" id="stepTag-${stage.id}">Step -</span>
              <span class="ce-approver-name">${escapeHTML(formatApprovalStageDisplayTitle(stage.name))} ${reviewerExtra}</span>
              ${isNotApplicable
                ? '<span class="ce-approver-note">Not required for CSC</span>'
                : isStageRequired ? '<span class="ce-req-badge">Required</span>' : ""}
            </div>
            <div class="ce-approver-col-right">
              <input type="checkbox"
                     class="ce-approver-checkbox"
                     id="approver-${stage.id}"
                     data-key="${stage.id}"
                     ${isPreChecked ? "checked" : ""}
                     ${isLocked ? "disabled" : ""}>
            </div>
          </div>
        `;
      })
      .join("");

    stages.forEach((stage) => {
      const input = document.getElementById(`approver-${stage.id}`);
      if (input && !isFormApprovalStageRequired(stage) && !stage.notApplicable &&
          !(reserveAutoApprovalEnabled && hasSelectedVenue && isSirAbelidaApprovalStage(stage))) {
        input.addEventListener("change", () => {
          if (getCoreApprovalRole(stage) === "hap") {
            state.hapSelectionTouched = true;
            if (input.checked) {
              showConfirmModal({
                title: "Confirm HAP Selection",
                text: "Checking Head of Academic Programs (HAP) indicates that participating students will be excused from their classes to attend this event.",
                confirmText: "Confirm",
                cancelText: "Cancel",
                triggerEl: input,
                onCancel: () => {
                  const currentCheckbox = document.getElementById(`approver-${stage.id}`);
                  if (!currentCheckbox) return;
                  currentCheckbox.checked = false;
                  currentCheckbox.dispatchEvent(new Event("change", { bubbles: true }));
                },
              });
            }
          }
          updateStepTags();
          state.dirty = true;
        });
      }
    });

    updateStepTags();
  }

  function setupApproverChain() {
    renderApprovers();
  }

  // 16. Custom 3-Column Scrollable Timepicker (Hour, Minute, AM/PM) & Daily Schedule
  const PICKER_HOURS = [
    "12",
    ...Array.from({ length: 11 }, (_, index) => String(index + 1).padStart(2, "0")),
  ];
  const PICKER_MINUTES = [];
  for (let i = 0; i < 60; i++) {
    PICKER_MINUTES.push(String(i).padStart(2, "0"));
  }
  const PICKER_PERIODS = ["AM", "PM"];

  function attachCustomTimepicker(fieldId, fallbackPeriod) {
    const input = document.getElementById(fieldId);
    const wrap = document.getElementById("picker-wrap-" + fieldId);
    const dropdown = document.getElementById("dropdown-" + fieldId);
    const toggleBtn = document.getElementById("btnToggle-" + fieldId);
    if (!input || !wrap || !dropdown) return;
    if (wrap.dataset.timepickerInit === "true") return;
    wrap.dataset.timepickerInit = "true";

    const hourCol = dropdown.querySelector('[data-col="hour"]');
    const minCol = dropdown.querySelector('[data-col="minute"]');
    const periodCol = dropdown.querySelector('[data-col="period"]');
    if (!hourCol || !minCol || !periodCol) return;

    const isStartTime = /start/i.test(fieldId);

    function parseCurrent() {
      const val = (input.value || "").trim();
      const match = /^(\d{1,2}):(\d{2})\s*(AM|PM)?$/i.exec(val);
      if (match) {
        return {
          h: match[1].padStart(2, "0"),
          m: match[2].padStart(2, "0"),
          p: (match[3] || "AM").toUpperCase(),
        };
      }
      return fallbackPeriod === "PM" ? { h: "08", m: "00", p: "PM" } : { h: "08", m: "00", p: "AM" };
    }

    function renderPickerOptions() {
      const current = parseCurrent();
      const allowedHours = PICKER_HOURS.filter((hour) => {
        const minutes = parseTimeInMinutes(`${hour}:00 ${current.p}`);
        return minutes !== null && minutes >= 240 && (isStartTime ? minutes < 1260 : minutes <= 1260);
      });
      hourCol.innerHTML = allowedHours.map((h) => `<div class="ce-timepicker-item" data-value="${h}" role="button" tabindex="0">${h}</div>`).join("");
      const allowedMinutes = current.p === "PM" && current.h === "09" ? ["00"] : PICKER_MINUTES;
      minCol.innerHTML = allowedMinutes.map((m) => `<div class="ce-timepicker-item" data-value="${m}" role="button" tabindex="0">${m}</div>`).join("");
      periodCol.innerHTML = PICKER_PERIODS.map((p) => `<div class="ce-timepicker-item" data-value="${p}" role="button" tabindex="0">${p}</div>`).join("");
    }

    renderPickerOptions();

    function syncActiveClasses(scrollToCenter) {
      const cur = parseCurrent();
      hourCol.querySelectorAll(".ce-timepicker-item").forEach((el) => {
        const isMatch = el.dataset.value === cur.h;
        el.classList.toggle("is-selected", isMatch);
        if (isMatch && scrollToCenter) el.scrollIntoView({ block: "center", behavior: "auto" });
      });
      minCol.querySelectorAll(".ce-timepicker-item").forEach((el) => {
        const isMatch = el.dataset.value === cur.m;
        el.classList.toggle("is-selected", isMatch);
        if (isMatch && scrollToCenter) el.scrollIntoView({ block: "center", behavior: "auto" });
      });
      periodCol.querySelectorAll(".ce-timepicker-item").forEach((el) => {
        const isMatch = el.dataset.value === cur.p;
        el.classList.toggle("is-selected", isMatch);
        if (isMatch && scrollToCenter) el.scrollIntoView({ block: "center", behavior: "auto" });
      });
    }

    function openDropdown() {
      document.querySelectorAll(".ce-timepicker-dropdown").forEach((d) => {
        if (d !== dropdown) d.hidden = true;
      });
      document.querySelectorAll(".ce-timepicker-input").forEach((inp) => {
        if (inp !== input) inp.setAttribute("aria-expanded", "false");
      });
      dropdown.hidden = false;
      input.setAttribute("aria-expanded", "true");
      syncActiveClasses(true);
    }

    function closeDropdown() {
      dropdown.hidden = true;
      input.setAttribute("aria-expanded", "false");
    }

    function updateValue(newH, newM, newP) {
      const cur = parseCurrent();
      const h = newH !== undefined ? newH : cur.h;
      const p = newP !== undefined ? newP : cur.p;
      const m = p === "PM" && h === "09" ? "00" : (newM !== undefined ? newM : cur.m);
      const nextMinutes = parseTimeInMinutes(`${h}:${m} ${p}`);
      if (nextMinutes === null || nextMinutes < 240 || (isStartTime ? nextMinutes >= 1260 : nextMinutes > 1260)) return;
      input.value = `${h}:${m} ${p}`;
      renderPickerOptions();
      syncActiveClasses(false);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    }

    hourCol.addEventListener("click", (e) => {
      const item = e.target.closest(".ce-timepicker-item");
      if (item) updateValue(item.dataset.value, undefined, undefined);
    });

    minCol.addEventListener("click", (e) => {
      const item = e.target.closest(".ce-timepicker-item");
      if (item) updateValue(undefined, item.dataset.value, undefined);
    });

    periodCol.addEventListener("click", (e) => {
      const item = e.target.closest(".ce-timepicker-item");
      if (item) updateValue(undefined, undefined, item.dataset.value);
    });

    input.addEventListener("click", () => {
      if (dropdown.hidden) openDropdown();
      else closeDropdown();
    });

    if (toggleBtn) {
      toggleBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (dropdown.hidden) openDropdown();
        else closeDropdown();
      });
    }

    wrap.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !dropdown.hidden) {
        closeDropdown();
        input.focus();
      }
    });

    document.addEventListener("click", (e) => {
      if (!wrap.contains(e.target)) {
        closeDropdown();
      }
    });
  }

  function setupCustomTimepickers() {
    attachCustomTimepicker("timeStart", "AM");
    attachCustomTimepicker("timeEnd", "PM");
  }

  function getDatesInRange(startDateStr, endDateStr) {
    if (!startDateStr) return [];
    const endStr = endDateStr || startDateStr;
    const [sy, sm, sd] = startDateStr.split("-").map(Number);
    const [ey, em, ed] = endStr.split("-").map(Number);
    const start = new Date(sy, sm - 1, sd);
    const end = new Date(ey, em - 1, ed);

    if (isNaN(start.getTime()) || isNaN(end.getTime()) || end < start) {
      return [startDateStr];
    }

    const dates = [];
    const curr = new Date(start);
    let count = 0;
    while (curr <= end && count < 60) {
      const y = curr.getFullYear();
      const m = String(curr.getMonth() + 1).padStart(2, "0");
      const d = String(curr.getDate()).padStart(2, "0");
      dates.push(`${y}-${m}-${d}`);
      curr.setDate(curr.getDate() + 1);
      count++;
    }
    return dates;
  }

  function renderDailyScheduleRows() {
    const listEl = document.getElementById("dailyScheduleList");
    if (!listEl) return;

    const form = document.getElementById("createEventMainForm");
    const dStart = form?.eventDate?.value;
    const dEnd = form?.eventDateEnd?.value || dStart;
    const dates = getDatesInRange(dStart, dEnd);

    if (dates.length === 0) {
      listEl.innerHTML = '<p class="ce-muted" style="padding: 12px 0;">Please select valid start and end dates.</p>';
      return;
    }

    const existing = {};
    listEl.querySelectorAll(".ce-daily-schedule-row").forEach((row) => {
      const dt = row.dataset.date;
      const s = row.querySelector(".ce-daily-start-input")?.value;
      const e = row.querySelector(".ce-daily-end-input")?.value;
      const included = row.querySelector(".ce-daily-participation")?.checked;
      if (dt) {
        existing[dt] = { start: s, end: e, included };
      }
    });
    if (state.participatingDates.size === 0) {
      dates.forEach((dateStr) => {
        const [y, m, d] = dateStr.split("-").map(Number);
        const dateObj = new Date(y, m - 1, d);
        if (dateObj.getDay() !== 0) state.participatingDates.add(dateStr);
      });
    } else {
      dates.forEach((dateStr) => {
        if (existing[dateStr]?.included !== undefined) return;
        const [y, m, d] = dateStr.split("-").map(Number);
        const dateObj = new Date(y, m - 1, d);
        if (dateObj.getDay() !== 0) state.participatingDates.add(dateStr);
      });
    }

    const defaultStart = form?.timeStart?.value || "08:00 AM";
    const defaultEnd = form?.timeEnd?.value || "08:00 PM";

    listEl.innerHTML = dates.map((dateStr, idx) => {
      const [y, m, d] = dateStr.split("-").map(Number);
      const dateObj = new Date(y, m - 1, d);
      const formattedDate = dateObj.toLocaleDateString("en-US", {
        weekday: "short",
        month: "short",
        day: "numeric",
        year: "numeric"
      });

      const startVal = existing[dateStr]?.start || defaultStart;
      const endVal = existing[dateStr]?.end || defaultEnd;
      const included = existing[dateStr]?.included !== undefined
        ? existing[dateStr].included
        : state.participatingDates.has(dateStr);

      return `
        <div class="ce-daily-schedule-row" data-date="${dateStr}" id="dailyRow_${idx}">
          <div class="ce-daily-date-col">
            <label class="ce-daily-participation-label">
              <input type="checkbox" class="ce-daily-participation" ${included ? "checked" : ""}>
              <span>Include date</span>
            </label>
            <span class="ce-daily-date-text">${escapeHTML(formattedDate)}</span>
          </div>

          <div class="ce-daily-time-col">
            <label for="dailyStart_${idx}" class="ce-daily-time-label">Start</label>
            <div class="ce-timepicker-wrap" id="picker-wrap-dailyStart_${idx}">
              <input type="text"
                     id="dailyStart_${idx}"
                     name="dailyStart_${idx}"
                     class="ce-timepicker-input ce-daily-start-input"
                     value="${escapeHTML(startVal)}"
                     min="04:00"
                     max="21:00"
                     readonly
                     required
                     placeholder="--:-- --"
                     aria-label="Start time for ${escapeHTML(formattedDate)}"
                     aria-expanded="false"
                     aria-haspopup="true">
              <button type="button" class="ce-timepicker-btn" id="btnToggle-dailyStart_${idx}" aria-label="Choose start time" tabindex="-1">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <circle cx="12" cy="12" r="10"></circle>
                  <polyline points="12 6 12 12 16 14"></polyline>
                </svg>
              </button>
              <div class="ce-timepicker-dropdown" id="dropdown-dailyStart_${idx}" hidden>
                <div class="ce-timepicker-cols">
                  <div class="ce-timepicker-col" data-col="hour" aria-label="Hours"></div>
                  <div class="ce-timepicker-col" data-col="minute" aria-label="Minutes"></div>
                  <div class="ce-timepicker-col" data-col="period" aria-label="Period"></div>
                </div>
              </div>
            </div>
          </div>

          <div class="ce-daily-time-col">
            <label for="dailyEnd_${idx}" class="ce-daily-time-label">End</label>
            <div class="ce-timepicker-wrap" id="picker-wrap-dailyEnd_${idx}">
              <input type="text"
                     id="dailyEnd_${idx}"
                     name="dailyEnd_${idx}"
                     class="ce-timepicker-input ce-daily-end-input"
                     value="${escapeHTML(endVal)}"
                     min="04:00"
                     max="21:00"
                     readonly
                     required
                     placeholder="--:-- --"
                     aria-label="End time for ${escapeHTML(formattedDate)}"
                     aria-expanded="false"
                     aria-haspopup="true">
              <button type="button" class="ce-timepicker-btn" id="btnToggle-dailyEnd_${idx}" aria-label="Choose end time" tabindex="-1">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <circle cx="12" cy="12" r="10"></circle>
                  <polyline points="12 6 12 16 14"></polyline>
                </svg>
              </button>
              <div class="ce-timepicker-dropdown" id="dropdown-dailyEnd_${idx}" hidden>
                <div class="ce-timepicker-cols">
                  <div class="ce-timepicker-col" data-col="hour" aria-label="Hours"></div>
                  <div class="ce-timepicker-col" data-col="minute" aria-label="Minutes"></div>
                  <div class="ce-timepicker-col" data-col="period" aria-label="Period"></div>
                </div>
              </div>
            </div>
            <p class="ce-daily-conflict" role="alert" hidden></p>
          </div>
        </div>
      `;
    }).join("");

    dates.forEach((_, idx) => {
      attachCustomTimepicker(`dailyStart_${idx}`, "AM");
      attachCustomTimepicker(`dailyEnd_${idx}`, "PM");

      const row = document.querySelector(`#dailyRow_${idx}`);
      const participation = row?.querySelector(".ce-daily-participation");
      if (participation) {
        participation.addEventListener("change", () => {
          const includedCount = [...document.querySelectorAll(".ce-daily-participation")]
            .filter((checkbox) => checkbox.checked).length;
          if (!participation.checked && includedCount === 0) {
            participation.checked = true;
            showToast("At least one event date must remain included.");
            return;
          }
          state.participatingDates.clear();
          document.querySelectorAll(".ce-daily-schedule-row").forEach((dateRow) => {
            if (dateRow.querySelector(".ce-daily-participation")?.checked) {
              state.participatingDates.add(dateRow.dataset.date);
            }
          });
          state.dirty = true;
          clearFieldError("dailySchedule");
          void checkDateHolidayNotice();
          updateAllReadinessChecks();
          updateLivePreview();
        });
      }
      const sInp = document.getElementById(`dailyStart_${idx}`);
      const eInp = document.getElementById(`dailyEnd_${idx}`);
      if (sInp) sInp.addEventListener("input", () => {
        state.dirty = true;
        clearFieldError("dailySchedule");
        if (idx === 0) syncRegistrationDeadlineWithEventStart();
        updateAllReadinessChecks();
        updateLivePreview();
      });
      if (sInp) sInp.addEventListener("blur", () => updateAllReadinessChecks());
      if (eInp) eInp.addEventListener("input", () => {
        state.dirty = true;
        clearFieldError("dailySchedule");
        updateAllReadinessChecks();
        updateLivePreview();
      });
      if (eInp) eInp.addEventListener("blur", () => updateAllReadinessChecks());
    });
  }

  function handleDailyScheduleToggle() {
    const sel = document.getElementById("dailySchedule");
    const wrapStart = document.getElementById("wrap-timeStart");
    const wrapEnd = document.getElementById("wrap-timeEnd");
    const wrapDaily = document.getElementById("wrap-dailyScheduleContainer");

    updateDailyScheduleAvailability();
    const isDifferent = sel?.value === "Different time by day";

    if (wrapStart) {
      wrapStart.hidden = isDifferent;
      wrapStart.style.display = isDifferent ? "none" : "";
    }
    if (wrapEnd) {
      wrapEnd.hidden = isDifferent;
      wrapEnd.style.display = isDifferent ? "none" : "";
    }
    if (wrapDaily) {
      wrapDaily.hidden = !isDifferent;
      wrapDaily.style.display = isDifferent ? "" : "none";
      if (isDifferent) {
        renderDailyScheduleRows();
      }
    }
    clearFieldError("dailySchedule");
    syncRegistrationDeadlineWithEventStart();
    updateAllReadinessChecks();
    updateLivePreview();
  }

  function updateDailyScheduleAvailability() {
    const select = document.getElementById("dailySchedule");
    const startDate = document.getElementById("eventDate")?.value;
    const endDate = document.getElementById("eventDateEnd")?.value;
    if (!select) return;
    const isMultiDay = Boolean(startDate && endDate && endDate > startDate);
    select.disabled = !isMultiDay;
    select.classList.toggle("ce-input--auto-linked", !isMultiDay);
    if (!isMultiDay && !state.isReusingEvent) select.value = "Same time each day";
  }

  function collectDailySchedules() {
    const list = [];
    const container = document.getElementById("dailyScheduleList");
    if (!container) return list;
    container.querySelectorAll(".ce-daily-schedule-row").forEach((row) => {
      if (!row.querySelector(".ce-daily-participation")?.checked) return;
      const dt = row.dataset.date;
      const sInput = row.querySelector(".ce-daily-start-input");
      const eInput = row.querySelector(".ce-daily-end-input");
      const dtText = row.querySelector(".ce-daily-date-text")?.textContent || dt;
      if (dt) {
        list.push({
          date: dt,
          dateFormatted: dtText,
          timeStart: sInput?.value || "",
          timeEnd: eInput?.value || "",
        });
      }
    });
    return list;
  }

  // 17. Optional contact phone input
  function setupContactPhoneInput() {
    const input = document.getElementById("contactPhone");
    if (!input) return;

    const error = document.getElementById("error-contactPhone");
    const wrap = document.getElementById("wrap-contactPhone");
    let hasShownError = false;
    let isProgrammaticInput = false;
    input.value = input.value.startsWith("09") ? input.value.replace(/\D/g, "").slice(0, 11) : "09";

    input.addEventListener("beforeinput", (event) => {
      const start = input.selectionStart ?? input.value.length;
      const end = input.selectionEnd ?? start;
      const inputType = event.inputType || "";
      const isBackwardDelete = inputType === "deleteContentBackward";
      const isForwardDelete = inputType === "deleteContentForward";

      if (inputType.startsWith("delete")) {
        if (start === end && ((isBackwardDelete && start <= 2) || (isForwardDelete && start <= 2))) {
          event.preventDefault();
          input.setSelectionRange(2, 2);
          return;
        }
        if (start !== end) {
          event.preventDefault();
          const value = input.value.startsWith("09") ? input.value : "09";
          const left = value.slice(2, Math.max(2, start));
          const right = value.slice(Math.max(2, end));
          input.value = `09${left}${right}`.slice(0, 11);
          const caret = 2 + left.length;
          input.setSelectionRange(caret, caret);
          input.dispatchEvent(new Event("input", { bubbles: true }));
        }
        return;
      }

      if (!inputType.startsWith("insert") || event.data == null) return;
      event.preventDefault();
      let digits = String(event.data).replace(/\D/g, "");
      if (inputType === "insertFromPaste" || inputType === "insertFromDrop" || inputType === "insertReplacementText") {
        if (digits.startsWith("09")) digits = digits.slice(2);
        else if (digits.startsWith("63")) {
          digits = digits.slice(2);
          if (digits.startsWith("9")) digits = digits.slice(1);
        }
        else if (digits.startsWith("0")) digits = digits.slice(1);
        else if (digits.startsWith("9") && digits.length >= 10) digits = digits.slice(1);
      }
      const value = input.value.startsWith("09") ? input.value : "09";
      const left = value.slice(2, Math.max(2, start));
      const right = value.slice(Math.max(2, end));
      const inserted = digits.slice(0, Math.max(0, 9 - left.length - right.length));
      input.value = `09${left}${inserted}${right}`.slice(0, 11);
      const caret = 2 + left.length + inserted.length;
      input.setSelectionRange(caret, caret);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });

    input.addEventListener("input", () => {
      if (isProgrammaticInput) return;
      const digits = input.value.replace(/\D/g, "");
      let suffix = digits;
      if (digits.startsWith("09")) suffix = digits.slice(2);
      else if (digits.startsWith("63")) {
        suffix = digits.slice(2);
        if (suffix.startsWith("9")) suffix = suffix.slice(1);
      }
      else if (digits.startsWith("0")) suffix = digits.slice(1);
      else if (digits.startsWith("9") && digits.length >= 10) suffix = digits.slice(1);
      const normalized = `09${suffix.slice(0, 9)}`;
      if (normalized !== input.value) {
        const caret = Math.max(2, Math.min(normalized.length, input.selectionStart ?? normalized.length));
        input.value = normalized;
        input.setSelectionRange(caret, caret);
        isProgrammaticInput = true;
        input.dispatchEvent(new Event("input", { bubbles: true }));
        isProgrammaticInput = false;
      }
      if (hasShownError) {
        const invalid = input.value !== "09" && !/^09\d{9}$/.test(input.value);
        if (error) {
          error.textContent = invalid ? "Contact number must be 11 digits starting with 09 (e.g. 09171234567)." : "";
          error.hidden = !invalid;
        }
        if (wrap) wrap.classList.toggle("has-error", invalid);
        if (invalid) input.setAttribute("aria-invalid", "true");
        else input.removeAttribute("aria-invalid");
      }
    });

    input.addEventListener("blur", () => {
      hasShownError = true;
      const invalid = input.value !== "09" && !/^09\d{9}$/.test(input.value);
      if (error) {
        error.textContent = invalid ? "Contact number must be 11 digits starting with 09 (e.g. 09171234567)." : "";
        error.hidden = !invalid;
      }
      if (wrap) wrap.classList.toggle("has-error", invalid);
      if (invalid) input.setAttribute("aria-invalid", "true");
      else input.removeAttribute("aria-invalid");
    });

    input.addEventListener("paste", (event) => {
      event.preventDefault();
      let digits = (event.clipboardData?.getData("text") || "").replace(/\D/g, "");
      if (digits.startsWith("09")) digits = digits.slice(2);
      else if (digits.startsWith("63")) {
        digits = digits.slice(2);
        if (digits.startsWith("9")) digits = digits.slice(1);
      }
      else if (digits.startsWith("0")) digits = digits.slice(1);
      else if (digits.startsWith("9") && digits.length >= 10) digits = digits.slice(1);
      const start = input.selectionStart ?? input.value.length;
      const end = input.selectionEnd ?? start;
      const value = input.value.startsWith("09") ? input.value : "09";
      const left = value.slice(2, Math.max(2, start));
      const right = value.slice(Math.max(2, end));
      const inserted = digits.slice(0, Math.max(0, 9 - left.length - right.length));
      input.value = `09${left}${inserted}${right}`.slice(0, 11);
      const caret = 2 + left.length + inserted.length;
      input.setSelectionRange(caret, caret);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });

    input.addEventListener("drop", (event) => {
      event.preventDefault();
      let digits = (event.dataTransfer?.getData("text") || "").replace(/\D/g, "");
      if (digits.startsWith("09")) digits = digits.slice(2);
      else if (digits.startsWith("63")) {
        digits = digits.slice(2);
        if (digits.startsWith("9")) digits = digits.slice(1);
      }
      else if (digits.startsWith("0")) digits = digits.slice(1);
      else if (digits.startsWith("9") && digits.length >= 10) digits = digits.slice(1);
      const start = input.selectionStart ?? input.value.length;
      const end = input.selectionEnd ?? start;
      const value = input.value.startsWith("09") ? input.value : "09";
      const left = value.slice(2, Math.max(2, start));
      const right = value.slice(Math.max(2, end));
      const inserted = digits.slice(0, Math.max(0, 9 - left.length - right.length));
      input.value = `09${left}${inserted}${right}`.slice(0, 11);
      const caret = 2 + left.length + inserted.length;
      input.setSelectionRange(caret, caret);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });

    input.addEventListener("cut", (event) => {
      event.preventDefault();
      const start = input.selectionStart ?? input.value.length;
      const end = input.selectionEnd ?? start;
      const value = input.value.startsWith("09") ? input.value : "09";
      const left = value.slice(2, Math.max(2, start));
      const right = value.slice(Math.max(2, end));
      input.value = `09${left}${right}`.slice(0, 11);
      const caret = 2 + left.length;
      input.setSelectionRange(caret, caret);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });

    input.addEventListener("keydown", (event) => {
      const start = input.selectionStart ?? 0;
      const end = input.selectionEnd ?? start;
      if (event.key === "Home") {
        event.preventDefault();
        input.setSelectionRange(2, 2);
      } else if (event.key.startsWith("Arrow") && start === end && start < 2) {
        event.preventDefault();
        input.setSelectionRange(2, 2);
      } else if (event.key === "ArrowLeft" && start === end && start <= 2) {
        event.preventDefault();
        input.setSelectionRange(2, 2);
      }
    });

    ["focus", "click", "keyup", "mouseup", "select"].forEach((eventName) => {
      input.addEventListener(eventName, () => {
        const start = input.selectionStart ?? 2;
        const end = input.selectionEnd ?? start;
        if (start < 2) input.setSelectionRange(2, Math.max(2, end));
      });
    });
  }

  // 18. Bullet Textarea Helper for Key Details and Requirements
  function setupBulletTextarea(id) {
    const textarea = document.getElementById(id);
    if (!textarea) return;

    if (!textarea.value.trim()) {
      textarea.value = "• ";
    }

    textarea.addEventListener("keydown", (e) => {
      const val = textarea.value;
      const selStart = textarea.selectionStart;
      const selEnd = textarea.selectionEnd;

      if (e.key === "Enter") {
        e.preventDefault();
        const before = val.substring(0, selStart);
        const after = val.substring(selEnd);
        const insert = "\n• ";
        textarea.value = before + insert + after;
        textarea.selectionStart = textarea.selectionEnd = selStart + insert.length;
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
      } else if (e.key === "Backspace") {
        const lineStart = val.lastIndexOf("\n", selStart - 1) + 1;
        const lineText = val.substring(lineStart, selStart);
        if (lineText === "• " && selStart === selEnd) {
          e.preventDefault();
          const before = val.substring(0, lineStart);
          const after = val.substring(selStart);
          textarea.value = before + after;
          textarea.selectionStart = textarea.selectionEnd = lineStart;
          textarea.dispatchEvent(new Event("input", { bubbles: true }));
        }
      }
    });

    textarea.addEventListener("paste", (e) => {
      e.preventDefault();
      const text = (e.clipboardData || window.clipboardData).getData("text") || "";
      const lines = text.split(/\r?\n/).map((l) => l.trim().replace(/^[•\-\*]\s*/, "")).filter(Boolean);
      const bulleted = lines.map((l) => "• " + l).join("\n");

      const val = textarea.value;
      const selStart = textarea.selectionStart;
      const selEnd = textarea.selectionEnd;

      if (val === "• " || !val.trim()) {
        textarea.value = bulleted || "• ";
        textarea.selectionStart = textarea.selectionEnd = textarea.value.length;
      } else {
        const before = val.substring(0, selStart);
        const after = val.substring(selEnd);
        textarea.value = before + (bulleted || "") + after;
        textarea.selectionStart = textarea.selectionEnd = selStart + (bulleted || "").length;
      }
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  // 19. No Numbers in Names Helper
  function setupNoNumbersInput(inputId, hintId) {
    const input = document.getElementById(inputId);
    const hint = document.getElementById(hintId);
    if (!input) return;

    let hintTimeout = null;
    function showBlockedHint() {
      if (!hint) return;
      hint.textContent = "Numbers are not allowed";
      hint.hidden = false;
      if (hintTimeout) clearTimeout(hintTimeout);
      hintTimeout = setTimeout(() => {
        hint.hidden = true;
      }, 2500);
    }

    input.addEventListener("beforeinput", (e) => {
      if (e.data && /\d/.test(e.data)) {
        e.preventDefault();
        showBlockedHint();
      }
    });

    input.addEventListener("input", () => {
      if (/\d/.test(input.value)) {
        input.value = input.value.replace(/\d+/g, "");
        showBlockedHint();
      }
    });

    input.addEventListener("paste", (e) => {
      const pasted = (e.clipboardData || window.clipboardData).getData("text") || "";
      if (/\d/.test(pasted)) {
        e.preventDefault();
        const cleaned = pasted.replace(/\d+/g, "");
        const start = input.selectionStart;
        const end = input.selectionEnd;
        const val = input.value;
        input.value = val.substring(0, start) + cleaned + val.substring(end);
        input.selectionStart = input.selectionEnd = start + cleaned.length;
        input.dispatchEvent(new Event("input", { bubbles: true }));
        showBlockedHint();
      }
    });
  }

  // 20. Confirmation Modal Helper
  // Keep in sync with the other role's create event page.
  function showConfirmModal({ title, text, summaryHtml, explainerText, confirmText, cancelText, onConfirm, onCancel, checkboxText, requireCheckbox, triggerEl, isSubmittingRef }) {
    const modal = document.getElementById("ceConfirmModal");
    const titleEl = document.getElementById("confirmModalTitle");
    const textEl = document.getElementById("confirmModalText");
    const summaryEl = document.getElementById("confirmModalSummary");
    const explainerEl = document.getElementById("confirmModalExplainer");
    const primaryBtn = document.getElementById("confirmModalPrimaryBtn");
    const cancelBtn = document.getElementById("confirmModalCancelBtn");
    const checkboxWrap = document.getElementById("confirmModalCheckboxWrap");
    const checkbox = document.getElementById("confirmModalCheckbox");
    const checkboxTextEl = document.getElementById("confirmModalCheckboxText");

    if (!modal || !primaryBtn) {
      console.error("[CreateEvent] Confirmation could not be opened: required modal controls are missing.", {
        modalFound: Boolean(modal),
        primaryButtonFound: Boolean(primaryBtn),
      });
      showToast("Couldn't open the confirmation dialog. Please refresh and try again.");
      return;
    }

    if (titleEl) titleEl.textContent = title || "Confirm Action";
    if (textEl) {
      if (text) {
        textEl.textContent = text;
        textEl.style.display = "";
      } else {
        textEl.textContent = "";
        textEl.style.display = "none";
      }
    }

    if (summaryEl) {
      if (summaryHtml) {
        summaryEl.innerHTML = summaryHtml;
        summaryEl.style.display = "flex";
      } else {
        summaryEl.innerHTML = "";
        summaryEl.style.display = "none";
      }
    }

    if (explainerEl) {
      if (explainerText) {
        explainerEl.textContent = explainerText;
        explainerEl.style.display = "block";
      } else {
        explainerEl.textContent = "";
        explainerEl.style.display = "none";
      }
    }

    if (primaryBtn) primaryBtn.textContent = confirmText || "Confirm";
    if (cancelBtn) {
      if (cancelText === null) {
        cancelBtn.hidden = true;
      } else {
        cancelBtn.hidden = false;
        cancelBtn.textContent = cancelText || "Cancel";
      }
    }

    const needsCheckbox = Boolean(checkboxText || requireCheckbox);
    if (checkboxWrap) {
      if (needsCheckbox) {
        checkboxWrap.style.display = "block";
        if (checkbox) {
          checkbox.checked = false;
          checkbox.setAttribute("aria-required", "true");
        }
        if (checkboxTextEl && typeof checkboxText === "string") {
          checkboxTextEl.textContent = checkboxText;
        }
      } else {
        checkboxWrap.style.display = "none";
        if (checkbox) {
          checkbox.checked = false;
          checkbox.removeAttribute("aria-required");
        }
      }
    }
    if (primaryBtn) primaryBtn.disabled = false;

    modal.hidden = false;
    modal.classList.add("is-visible");

    // Keydown trap for focus and Escape
    const handleModalKeydown = (e) => {
      if (e.key === "Escape") {
        if (isSubmittingRef && isSubmittingRef()) return;
        e.preventDefault();
        e.stopPropagation();
        closeModal();
        if (typeof onCancel === "function") onCancel();
        return;
      }
      if (e.key === "Tab") {
        const focusable = modal.querySelectorAll('button:not([disabled]):not([hidden]), [href], input:not([disabled]):not([hidden]), [tabindex]:not([tabindex="-1"])');
        if (focusable.length === 0) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (e.shiftKey) {
          if (document.activeElement === first) {
            e.preventDefault();
            last.focus();
          }
        } else {
          if (document.activeElement === last) {
            e.preventDefault();
            first.focus();
          }
        }
      }
    };
    document.addEventListener("keydown", handleModalKeydown, true);

    if (needsCheckbox && checkbox) {
      checkbox.focus();
    } else if (cancelBtn && !cancelBtn.hidden) {
      cancelBtn.focus();
    } else {
      primaryBtn?.focus();
    }

    function closeModal() {
      document.removeEventListener("keydown", handleModalKeydown, true);
      modal.removeEventListener("click", handlePrimaryActionClick);
      modal.hidden = true;
      modal.classList.remove("is-visible");
      if (summaryEl) {
        summaryEl.innerHTML = "";
        summaryEl.style.display = "none";
      }
      if (explainerEl) {
        explainerEl.textContent = "";
        explainerEl.style.display = "none";
      }
      if (textEl) textEl.style.display = "";
      if (cancelBtn) cancelBtn.hidden = false;
      if (checkboxWrap) checkboxWrap.style.display = "none";
      if (checkbox) {
        checkbox.checked = false;
        checkbox.removeAttribute("aria-required");
        checkbox.onchange = null;
      }
      if (primaryBtn) {
        primaryBtn.disabled = false;
      }
      if (cancelBtn) cancelBtn.onclick = null;
      modal.onclick = null;
      if (triggerEl && typeof triggerEl.focus === "function") {
        try { triggerEl.focus(); } catch (e) {}
      }
    }

    if (checkbox && needsCheckbox) {
      checkbox.onchange = null;
    }

    let confirmationInProgress = false;
    const handlePrimaryActionClick = async (event) => {
      const clickedButton = event.target instanceof Element
        ? event.target.closest("#confirmModalPrimaryBtn")
        : null;
      if (clickedButton !== primaryBtn) return;
      event.preventDefault();
      if (confirmationInProgress) {
        console.warn("[CreateEvent] Confirmation action ignored because it is already in progress.");
        return;
      }
      if (needsCheckbox && !checkbox?.checked) {
        console.warn("[CreateEvent] Confirmation action stopped: required confirmation checkbox is unavailable or unchecked.", {
          checkboxFound: Boolean(checkbox),
        });
        alert("Please confirm that the event details are accurate before submitting.");
        checkbox?.focus();
        return;
      }

      confirmationInProgress = true;
      primaryBtn.disabled = true;
      try {
        if (typeof onConfirm === "function") {
          await onConfirm(closeModal);
        } else {
          closeModal();
        }
      } catch (error) {
        console.error("Could not complete confirmation action:", error);
        showToast(getFriendlyFunctionError(error, "Couldn't complete that action. Please try again."));
      } finally {
        if (!modal.hidden) {
          confirmationInProgress = false;
          primaryBtn.disabled = false;
        }
      }
    };
    modal.addEventListener("click", handlePrimaryActionClick);

    cancelBtn.onclick = () => {
      if (isSubmittingRef && isSubmittingRef()) return;
      closeModal();
      if (typeof onCancel === "function") onCancel();
    };

    modal.onclick = (e) => {
      if (e.target === modal) {
        if (isSubmittingRef && isSubmittingRef()) return;
        closeModal();
        if (typeof onCancel === "function") onCancel();
      }
    };
  }

  function removeHighlight(id) {
    if (state.highlightedFields.has(id)) {
      state.highlightedFields.delete(id);
      const wrap = document.getElementById(`wrap-${id}`);
      if (wrap) wrap.classList.remove("is-copied-highlight");
    }
  }

  function updateDescCounter() {
    const desc = document.getElementById("description");
    const counter = document.getElementById("descCharCounter");
    if (desc && counter) {
      counter.textContent = `${desc.value.length} / 1500`;
    }
  }

  function updateRationaleCounter() {
    const el = document.getElementById("rationale");
    const counter = document.getElementById("rationaleCharCounter");
    if (el && counter) {
      counter.textContent = `${el.value.length} / 1500`;
    }
  }

  function checkVenueCapacityHint() {
    const venueEl = document.getElementById("venue");
    const hint = document.getElementById("venueCapacityHint");
    const venueHint = document.getElementById("venueHint");
    const weatherEl = document.getElementById("weatherContingency");
    const capacityInput = document.getElementById("maxCapacity");
    if (!venueEl) return;

    const selectedVenues = getSelectedVenues();
    const chosenVenue = selectedVenues[0] || "";
    const venueRecords = selectedVenues.map((name) => VENUES_FLAT_MAP[name]).filter(Boolean);
    const venueRecord = venueRecords.length ? venueRecords[0] : null;
    const maxVenueLimit = selectedVenueCapacityLimit(selectedVenues, venueRecords, null);
    const isOutsideVenueSelected = selectedVenues.includes("Others | Outside PUP");
    const capacityWrap = document.getElementById("wrap-maxCapacity");
    if (capacityWrap) capacityWrap.hidden = isOutsideVenueSelected;
    if (capacityInput) {
      capacityInput.required = !isOutsideVenueSelected;
      if (isOutsideVenueSelected) {
        capacityInput.removeAttribute("min");
        capacityInput.step = "any";
        clearFieldError("maxCapacity");
      } else {
        capacityInput.min = "1";
        capacityInput.step = "1";
      }
    }

    if (venueHint) {
      venueHint.textContent = selectedVenues.length
        ? "You can select multiple venues for one event. You may combine PUP Biñan, PUP Canlalay, off-campus, and online venues depending on your event's arrangements."
        : "Select all locations where the event will take place.";
    }

    if (maxVenueLimit) {
      if (hint) hint.textContent = `Enter the maximum number of participants allowed for this event. Maximum for selected venues: ${maxVenueLimit} attendees.`;
      if (capacityInput) {
        capacityInput.max = String(maxVenueLimit);
      }
    } else {
      if (hint) hint.textContent = "Enter the maximum number of participants allowed for this event. The number must not exceed the maximum capacity of the selected venue or venues.";
      if (capacityInput) {
        capacityInput.removeAttribute("max");
      }
    }

    if (weatherEl) {
      const type = venueRecord?.type ? String(venueRecord.type).toLowerCase() : "";
      if (type === "indoor") {
        weatherEl.value = "Indoor";
      } else if (type === "online") {
        weatherEl.value = "Online";
      } else if (type === "outdoor") {
        weatherEl.value = "Outdoor - It might rain or it might be too hot.";
      } else {
        weatherEl.value = "";
      }
      weatherEl.dispatchEvent(new Event("input", { bubbles: true }));
    }

    // Toggle conditional venue fields
    const wrapOutsideName = document.getElementById("wrap-customVenueName");
    const wrapOutsideAddr = document.getElementById("wrap-customVenueAddress");
    const wrapOnlineLink = document.getElementById("wrap-onlineMeetingLink");

    const isInsideOther = selectedVenues.some(
      (name) => name.trim().toLowerCase() === "others | inside pup",
    );
    const isOutside = selectedVenues.some(
      (name) => name.trim().toLowerCase() === "others | outside pup",
    );
    const isCustomVenue = isOutside || isInsideOther;
    const vLower = chosenVenue.toLowerCase();
    const isOnline = vLower.includes("online") || venueRecord?.type === "online";

    if (wrapOutsideName) {
      wrapOutsideName.hidden = !isCustomVenue;
      wrapOutsideName.style.display = isCustomVenue ? "" : "none";
      const lbl = wrapOutsideName.querySelector("label");
      const inp = document.getElementById("customVenueName");
      if (lbl) {
        lbl.innerHTML = isInsideOther ? 'Building <span class="ce-req">*</span>' : 'Venue Name <span class="ce-req">*</span>';
      }
      if (inp) {
        inp.placeholder = isInsideOther ? "e.g. Main Building" : "e.g. Grand Ballroom, Tagaytay Country Hotel";
      }
      if (!isCustomVenue) {
        clearFieldError("customVenueName");
      }
    }
    if (wrapOutsideAddr) {
      wrapOutsideAddr.hidden = !isCustomVenue;
      wrapOutsideAddr.style.display = isCustomVenue ? "" : "none";
      const lbl = wrapOutsideAddr.querySelector("label");
      const inp = document.getElementById("customVenueAddress");
      const roomWrap = document.getElementById("roomNumberInputWrap");
      if (lbl) {
        lbl.innerHTML = isInsideOther ? 'Room Number <span class="ce-req">*</span>' : 'Exact Address <span class="ce-req">*</span>';
      }
      if (inp) {
        inp.placeholder = isInsideOther ? "Type a room number and press Enter" : "e.g. Aguinaldo Highway, Silang Junction North, Tagaytay City, Cavite";
        inp.readOnly = false;
      }
      if (roomWrap) roomWrap.hidden = !isInsideOther;
      if (!isCustomVenue) {
        clearFieldError("customVenueAddress");
      }
    }
    if (wrapOnlineLink) {
      wrapOnlineLink.hidden = !isOnline;
      wrapOnlineLink.style.display = isOnline ? "" : "none";
      if (!isOnline) {
        clearFieldError("onlineMeetingLink");
      }
    }

    renderAdminDocuments();
    updateAllReadinessChecks();
  }

  // 21. Check Duplicate Event Name against Past Events
  function checkDuplicateNameWarning() {
    const nameEl = document.getElementById("eventName");
    const notice = document.getElementById("duplicateNotice");
    if (!nameEl || !notice) return;

    const val = nameEl.value.trim().toLowerCase();
    if (val.length < 4) {
      notice.hidden = true;
      notice.textContent = "";
      return;
    }

    const past = loadCurrentUserEvents();
    const match = past.find((ev) => {
      const t = (ev.title || ev.eventName || "").toLowerCase().trim();
      return t === val && String(ev.id || ev.eventId) !== String(state.editingEventId || "");
    });

    if (match) {
      notice.textContent = `Note: You previously held an event titled "${match.title || match.eventName}". You may proceed or adjust the name.`;
      notice.hidden = false;
    } else {
      notice.hidden = true;
      notice.textContent = "";
    }
  }

  // 22. Check active event dates against the Calendar holiday source
  let holidayNoticeRequestSequence = 0;
  async function checkCurrentDateHolidayNotice() {
    let result;
    do {
      result = await checkDateHolidayNotice();
    } while (result.stale);
    return result;
  }

  async function checkDateHolidayNotice() {
    const requestSequence = ++holidayNoticeRequestSequence;
    const form = document.getElementById("createEventMainForm");
    const notice = document.getElementById("holidayNotice");
    if (!form || !notice) {
      return { conflicts: [], unavailable: false, message: "" };
    }

    const startDate = form.eventDate?.value || "";
    const endDate = form.eventDateEnd?.value || startDate;
    const getDateRange = () => {
      const isValidDate = (value) => {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
        const parsed = new Date(`${value}T00:00:00.000Z`);
        return !Number.isNaN(parsed.getTime()) &&
          parsed.toISOString().slice(0, 10) === value;
      };
      if (!isValidDate(startDate)) return [];
      if (!isValidDate(endDate) || endDate < startDate) return [startDate];
      const dates = [];
      const cursor = new Date(`${startDate}T00:00:00.000Z`);
      const end = new Date(`${endDate}T00:00:00.000Z`);
      while (cursor <= end && dates.length < 800) {
        dates.push(cursor.toISOString().slice(0, 10));
        cursor.setUTCDate(cursor.getUTCDate() + 1);
      }
      return dates;
    };
    const allDates = getDateRange();
    const dailyRows = [
      ...form.querySelectorAll("#dailyScheduleList .ce-daily-schedule-row"),
    ];
    let activeDates = allDates;
    if (form.dailySchedule?.value === "Different time by day" && dailyRows.length) {
      const displayedDates = new Set(dailyRows.map((row) => row.dataset.date));
      const includedDates = dailyRows
        .filter((row) => row.querySelector(".ce-daily-participation")?.checked)
        .map((row) => row.dataset.date);
      const unlistedDates = allDates.filter((date) => !displayedDates.has(date));
      activeDates = [...new Set([...includedDates, ...unlistedDates])];
    }
    if (activeDates.length === 0) {
      notice.hidden = true;
      notice.textContent = "";
      notice.classList.remove("is-warning");
      notice.setAttribute("role", "status");
      notice.setAttribute("aria-live", "polite");
      return { conflicts: [], unavailable: false, message: "" };
    }

    try {
      const { fetchMonthHolidays } = await import("../holidayService.js");
      const months = [...new Set(activeDates.map((date) => date.slice(0, 7)))];
      const holidayGroups = await Promise.all(months.map((month) => {
        const [year, monthNumber] = month.split("-").map(Number);
        return fetchMonthHolidays(year, monthNumber - 1);
      }));
      if (requestSequence !== holidayNoticeRequestSequence) {
        return { conflicts: [], unavailable: false, message: "", stale: true };
      }

      const activeDateSet = new Set(activeDates);
      const holidaysByDate = new Map();
      holidayGroups.flat().forEach((holiday) => {
        const date = String(holiday?.date || "").slice(0, 10);
        if (!activeDateSet.has(date)) return;
        const names = holidaysByDate.get(date) || new Set();
        names.add(String(holiday.title || holiday.name || "Holiday"));
        holidaysByDate.set(date, names);
      });
      const conflicts = activeDates.flatMap((date) =>
        [...(holidaysByDate.get(date) || [])].map((holidayName) => ({
          date,
          holidayName,
        })),
      );
      const formatDate = (dateStr) => new Intl.DateTimeFormat("en-US", {
        month: "long",
        day: "numeric",
        year: "numeric",
        timeZone: "UTC",
      }).format(new Date(`${dateStr}T00:00:00.000Z`));
      const message = conflicts.length
        ? conflicts.map(({ date, holidayName }) =>
          `Event cannot be scheduled on ${formatDate(date)} (${holidayName} — Calendar holiday). Please choose another date or exclude this date.`,
        ).join(" ")
        : "";
      notice.textContent = message;
      notice.hidden = !message;
      notice.classList.toggle("is-warning", Boolean(message));
      notice.setAttribute("role", message ? "alert" : "status");
      notice.setAttribute("aria-live", message ? "assertive" : "polite");
      return { conflicts, unavailable: false, message };
    } catch (error) {
      if (requestSequence !== holidayNoticeRequestSequence) {
        return { conflicts: [], unavailable: false, message: "", stale: true };
      }
      console.error("[CreateEvent] Calendar holiday lookup failed:", error);
      const message = "Could not verify event dates against the system calendar. Please try again.";
      notice.textContent = message;
      notice.hidden = false;
      notice.classList.add("is-warning");
      notice.setAttribute("role", "alert");
      notice.setAttribute("aria-live", "assertive");
      return { conflicts: [], unavailable: true, message };
    }
  }

  // 23. Category Dropdown: Multi-Select with Checkboxes (1 to 3)
  function setupRoomNumberInput() {
    const input = document.getElementById("customVenueAddress");
    const chips = document.getElementById("roomNumberChips");
    if (!input || !chips) return;

    const isInsideVenueSelected = () => getSelectedVenues().some(
      (name) => name.trim().toLowerCase() === "others | inside pup",
    );

    const normalizeRoom = (digits) => {
      if (!/^\d{2}$/.test(digits)) return "";
      return `${digits.charAt(0)}0${digits.charAt(1)}`;
    };

    const render = () => {
      chips.innerHTML = state.roomNumbers.map((room, index) => `
        <div class="ce-chip" data-room-index="${index}">
          <span class="ce-chip-label">${escapeHTML(room)}</span>
          <button type="button" class="ce-chip-remove" aria-label="Remove room ${escapeHTML(room)}" data-remove-room="${index}">X</button>
        </div>
      `).join("");
      chips.querySelectorAll("[data-remove-room]").forEach((button) => {
        button.addEventListener("click", () => {
          state.roomNumbers.splice(Number(button.dataset.removeRoom), 1);
          render();
          clearFieldError("customVenueAddress");
        });
      });
    };

    input.addEventListener("input", () => {
      if (isInsideVenueSelected()) {
        input.value = input.value.replace(/\D/g, "").slice(0, 2);
      }
    });
    input.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || !isInsideVenueSelected()) return;
      event.preventDefault();
      const room = normalizeRoom(input.value);
      if (!room) {
        markError("customVenueAddress", "Enter exactly two digits for the room number.");
        showToast("Enter exactly two digits for the room number.");
        return;
      }
      if (state.roomNumbers.includes(room)) {
        markError("customVenueAddress", "This room number has already been added.");
        showToast("This room number has already been added.");
        return;
      }
      state.roomNumbers.push(room);
      input.value = "";
      clearFieldError("customVenueAddress");
      render();
    });
    render();
  }

  function setupCategoryDropdown() {
    const btn = document.getElementById("catDropdownBtn");
    const menu = document.getElementById("catDropdownMenu");
    const textSpan = document.getElementById("catBtnText");
    if (!btn || !menu) return;

    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      state.categoryDropdownOpen = !state.categoryDropdownOpen;
      menu.classList.toggle("is-open", state.categoryDropdownOpen);
      btn.setAttribute("aria-expanded", String(state.categoryDropdownOpen));
    });

    document.addEventListener("click", (e) => {
      if (!menu.contains(e.target) && !btn.contains(e.target)) {
        state.categoryDropdownOpen = false;
        menu.classList.remove("is-open");
        btn.setAttribute("aria-expanded", "false");
      }
    });

    const checkboxes = menu.querySelectorAll(".ce-cat-checkbox");

    function updateLabelAndCount() {
      const checkedValues = Array.from(checkboxes)
        .filter((c) => c.checked)
        .map((c) => c.value);
      const checked = new Set(checkedValues);
      const selected = [
        ...state.selectedCategories.filter((category) => checked.has(category)),
        ...checkedValues.filter((category) => !state.selectedCategories.includes(category)),
      ];

      state.selectedCategories = selected;

      checkboxes.forEach((cb) => {
        if (!cb.checked && selected.length >= 3) {
          cb.disabled = true;
          cb.parentElement.classList.add("is-disabled");
        } else {
          cb.disabled = false;
          cb.parentElement.classList.remove("is-disabled");
        }
      });

      if (selected.length === 0) {
        textSpan.textContent = "Select 1 to 3 categories...";
      } else {
        textSpan.textContent = `${sortCategories(selected).join(", ")} (${selected.length}/3)`;
      }

      state.dirty = true;
      clearFieldError("category");
      removeHighlight("category");
      updateAllReadinessChecks();
      updateLivePreview();
    }

    checkboxes.forEach((cb) => {
      cb.addEventListener("change", () => {
        updateLabelAndCount();
      });
    });

    updateLabelAndCount();
  }

  // 24. Participating Faculty Members: Searchable Chips (Optional)
  function setupFacultyChipsInput() {
    const input = document.getElementById("facultySearchInput");
    const suggestions = document.getElementById("facultySuggestions");
    if (!input || !suggestions) return;

    let activeSuggestionIndex = -1;

    function renderSuggestions(queryText) {
      const q = String(queryText || "").trim().toLowerCase();
      const allFaculty = loadFacultyPool();

      let matches = [];
      if (!q) {
        matches = allFaculty.filter((f) => {
          return !state.participatingFaculty.some((pf) => pf.id === f.id || pf.name.toLowerCase() === f.name.toLowerCase());
        }).slice(0, 8);
      } else {
        matches = allFaculty.filter((f) => {
          const notAdded = !state.participatingFaculty.some((pf) => pf.id === f.id || pf.name.toLowerCase() === f.name.toLowerCase());
          const matchName = f.name && f.name.toLowerCase().includes(q);
          const matchEmail = f.email && f.email.toLowerCase().includes(q);
          const matchDept = f.department && f.department.toLowerCase().includes(q);
          return notAdded && (matchName || matchEmail || matchDept);
        }).slice(0, 8);
      }

      activeSuggestionIndex = -1;

      if (matches.length === 0) {
        if (q) {
          suggestions.innerHTML = `
            <div class="ce-chip-suggestion-empty" style="padding: 10px 14px; color: #8a7c73; font-size: 13px;">
              No teachers found in database. Press Enter to add &ldquo;${escapeHTML(input.value.trim())}&rdquo;
            </div>
          `;
          suggestions.hidden = false;
          suggestions.classList.add("is-open");
        } else {
          suggestions.hidden = true;
          suggestions.classList.remove("is-open");
          suggestions.innerHTML = "";
        }
        return;
      }

      suggestions.innerHTML = matches.map((f, idx) => `
        <div class="ce-chip-suggestion-item" data-item-idx="${idx}" data-faculty-id="${escapeHTML(f.id)}" data-faculty-name="${escapeHTML(f.name)}" data-faculty-email="${escapeHTML(f.email || "")}" data-faculty-dept="${escapeHTML(f.department || "")}">
          <div style="display: flex; align-items: center; justify-content: space-between; gap: 8px;">
            <strong>${escapeHTML(f.name)}</strong>
            <span style="font-size: 11px; padding: 2px 6px; border-radius: 4px; background: #f4efe4; color: #701219; font-weight: 600;">Faculty</span>
          </div>
          <small style="color: #6b7280; font-size: 12px; margin-top: 2px; display: block;">
            ${f.department ? escapeHTML(f.department) + " • " : ""}${escapeHTML(f.email || "Faculty")}
          </small>
        </div>
      `).join("");

      suggestions.hidden = false;
      suggestions.classList.add("is-open");

      suggestions.querySelectorAll(".ce-chip-suggestion-item").forEach((item) => {
        item.addEventListener("click", () => {
          addFacultyChip({
            id: item.dataset.facultyId,
            name: item.dataset.facultyName,
            email: item.dataset.facultyEmail,
            department: item.dataset.facultyDept,
          });
          input.value = "";
          suggestions.hidden = true;
          suggestions.classList.remove("is-open");
          suggestions.innerHTML = "";
          input.focus();
        });
      });
    }

    input.addEventListener("focus", () => {
      renderSuggestions(input.value);
    });

    input.addEventListener("input", () => {
      renderSuggestions(input.value);
    });

    input.addEventListener("keydown", (e) => {
      const items = suggestions.querySelectorAll(".ce-chip-suggestion-item");
      if (e.key === "ArrowDown") {
        e.preventDefault();
        if (items.length > 0) {
          activeSuggestionIndex = (activeSuggestionIndex + 1) % items.length;
          items.forEach((it, i) => it.classList.toggle("is-active", i === activeSuggestionIndex));
          items[activeSuggestionIndex]?.scrollIntoView({ block: "nearest" });
        }
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        if (items.length > 0) {
          activeSuggestionIndex = (activeSuggestionIndex - 1 + items.length) % items.length;
          items.forEach((it, i) => it.classList.toggle("is-active", i === activeSuggestionIndex));
          items[activeSuggestionIndex]?.scrollIntoView({ block: "nearest" });
        }
      } else if (e.key === "Enter") {
        e.preventDefault();
        if (activeSuggestionIndex >= 0 && items[activeSuggestionIndex]) {
          items[activeSuggestionIndex].click();
        } else if (items.length > 0 && input.value.trim()) {
          items[0].click();
        } else if (input.value.trim()) {
          const customName = input.value.trim().replace(/\d+/g, "");
          if (customName) {
            addFacultyChip({
              id: "custom-" + Date.now(),
              name: customName,
              email: "Faculty Member",
              department: "Faculty",
            });
            input.value = "";
            suggestions.hidden = true;
            suggestions.classList.remove("is-open");
          }
        }
      } else if (e.key === "Escape") {
        suggestions.hidden = true;
        suggestions.classList.remove("is-open");
      }
    });

    document.addEventListener("click", (e) => {
      if (!input.contains(e.target) && !suggestions.contains(e.target)) {
        suggestions.hidden = true;
        suggestions.classList.remove("is-open");
      }
    });

    renderFacultyChipsList();
  }

  function isSameFaculty(first, second) {
    if (!first || !second) return false;
    const firstId = String(first.id || "").trim();
    const secondId = String(second.id || "").trim();
    const firstName = normalizeFacultySearchText(first.name);
    const secondName = normalizeFacultySearchText(second.name);
    return (firstId && secondId && firstId === secondId) ||
      Boolean(firstName && secondName && firstName === secondName);
  }

  function isFacultyInChargeSelected() {
    const selected = state.facultyInCharge;
    if (!isOrganizerPage || !selected?.id || !selected?.name) return !isOrganizerPage;
    const registered = loadFacultyPool().some((faculty) => isSameFaculty(faculty, selected));
    const duplicate = state.participatingFaculty.some((faculty) => isSameFaculty(faculty, selected));
    return registered && !duplicate;
  }

  function setupFacultyInChargeInput() {
    if (!isOrganizerPage) return;
    const input = document.getElementById("facultyInChargeSearchInput");
    const suggestions = document.getElementById("facultyInChargeSuggestions");
    const chip = document.getElementById("facultyInChargeChip");
    const duplicateHint = document.getElementById("facultyInChargeDuplicateHint");
    if (!input || !suggestions || !chip) return;

    let activeSuggestionIndex = -1;
    let debounceTimer;

    function setDuplicateHint(message) {
      if (!duplicateHint) return;
      duplicateHint.textContent = message;
      duplicateHint.hidden = !message;
    }

    function closeSuggestions() {
      suggestions.hidden = true;
      suggestions.classList.remove("is-open");
      input.setAttribute("aria-expanded", "false");
      activeSuggestionIndex = -1;
    }

    function renderSelectedFaculty() {
      const selected = state.facultyInCharge;
      chip.hidden = !selected;
      chip.innerHTML = selected
        ? `<span class="ce-chip-label">${escapeHTML(selected.name)}</span><button type="button" class="ce-chip-remove" id="removeFacultyInCharge" aria-label="Remove ${escapeHTML(selected.name)}">✕</button>`
        : "";
      const removeButton = chip.querySelector("#removeFacultyInCharge");
      removeButton?.addEventListener("click", () => {
        state.facultyInCharge = null;
        input.value = "";
        input.focus();
        state.dirty = true;
        setDuplicateHint("");
        clearFieldError("facultyInCharge");
        renderSelectedFaculty();
        updateAllReadinessChecks();
        updateLivePreview();
      });
    }

    function chooseFaculty(faculty) {
      if (state.participatingFaculty.some((selected) => isSameFaculty(selected, faculty))) {
        setDuplicateHint("This faculty member is already listed as a participating faculty member.");
        closeSuggestions();
        return;
      }
      state.facultyInCharge = {
        id: faculty.id,
        name: faculty.name,
        department: faculty.department || "",
        facultyId: faculty.facultyId || "",
      };
      input.value = "";
      setDuplicateHint("");
      state.dirty = true;
      clearFieldError("facultyInCharge");
      renderSelectedFaculty();
      closeSuggestions();
      updateAllReadinessChecks();
      updateLivePreview();
    }

    function renderSuggestions(queryText) {
      const query = normalizeFacultySearchText(queryText);
      const allFaculty = loadFacultyPool();
      if (facultyLoadState === "loading") {
        suggestions.innerHTML = '<div class="ce-chip-suggestion-empty" role="status">Loading faculty...</div>';
        suggestions.hidden = false;
        suggestions.classList.add("is-open");
        input.setAttribute("aria-expanded", "true");
        return;
      }
      if (facultyLoadState === "error") {
        suggestions.innerHTML = `<div class="ce-chip-suggestion-empty" role="alert">${escapeHTML(facultyLoadError || "Faculty list could not be loaded. Please try again.")}</div>`;
        suggestions.hidden = false;
        suggestions.classList.add("is-open");
        input.setAttribute("aria-expanded", "true");
        return;
      }

      const matches = allFaculty.filter((faculty) => {
        if (state.participatingFaculty.some((selected) => isSameFaculty(selected, faculty))) return false;
        const searchableText = normalizeFacultySearchText([
          faculty.name,
          faculty.searchableName,
          faculty.facultyId,
          faculty.id,
          faculty.department,
        ].filter(Boolean).join(" "));
        return !query || searchableText.includes(query);
      }).slice(0, 8);
      const duplicateMatch = query && allFaculty.some((faculty) =>
        state.participatingFaculty.some((selected) => isSameFaculty(selected, faculty)) &&
        normalizeFacultySearchText([faculty.name, faculty.searchableName, faculty.facultyId, faculty.id, faculty.department].filter(Boolean).join(" ")).includes(query),
      );

      activeSuggestionIndex = -1;
      if (!matches.length) {
        setDuplicateHint(duplicateMatch
          ? "This faculty member is already listed as a participating faculty member."
          : "");
        suggestions.innerHTML = '<div class="ce-chip-suggestion-empty" role="status">No faculty found</div>';
        suggestions.hidden = false;
        suggestions.classList.add("is-open");
        input.setAttribute("aria-expanded", "true");
        return;
      }

      setDuplicateHint(duplicateMatch
        ? "This faculty member is already listed as a participating faculty member."
        : "");
      suggestions.innerHTML = matches.map((faculty, index) => {
        const secondary = [faculty.department, faculty.facultyId || faculty.id].filter(Boolean).join(" • ");
        return `<div class="ce-chip-suggestion-item" role="option" aria-selected="false" data-item-idx="${index}" data-faculty-id="${escapeHTML(faculty.id)}">
          <strong>${escapeHTML(faculty.name)}</strong>
          ${secondary ? `<small>${escapeHTML(secondary)}</small>` : ""}
        </div>`;
      }).join("");
      suggestions.hidden = false;
      suggestions.classList.add("is-open");
      input.setAttribute("aria-expanded", "true");
      suggestions.querySelectorAll(".ce-chip-suggestion-item").forEach((item, index) => {
        item.addEventListener("mousedown", (event) => event.preventDefault());
        item.addEventListener("click", () => chooseFaculty(matches[index]));
      });
    }

    function scheduleSuggestions() {
      window.clearTimeout(debounceTimer);
      debounceTimer = window.setTimeout(() => renderSuggestions(input.value), 200);
    }

    input.addEventListener("focus", () => renderSuggestions(input.value));
    input.addEventListener("input", () => {
      state.facultyInCharge = null;
      renderSelectedFaculty();
      setDuplicateHint("");
      clearFieldError("facultyInCharge");
      state.dirty = true;
      activeSuggestionIndex = -1;
      scheduleSuggestions();
      updateAllReadinessChecks();
      updateLivePreview();
    });
    input.addEventListener("faculty-pool-updated", () => {
      if (state.facultyInCharge) {
        const match = loadFacultyPool().find((faculty) => isSameFaculty(faculty, state.facultyInCharge));
        if (match) {
          state.facultyInCharge = { ...match };
          updateLivePreview();
        }
        renderSelectedFaculty();
      }
      if (!suggestions.hidden) renderSuggestions(input.value);
    });
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !suggestions.hidden) {
        event.preventDefault();
        window.clearTimeout(debounceTimer);
        const selectedIndex = activeSuggestionIndex;
        renderSuggestions(input.value);
        const currentItems = [...suggestions.querySelectorAll(".ce-chip-suggestion-item")];
        if (currentItems.length) {
          const index = selectedIndex < 0 ? 0 : selectedIndex;
          chooseFaculty(matchesFromVisibleItems(currentItems)[index]);
        }
        return;
      }
      const items = [...suggestions.querySelectorAll(".ce-chip-suggestion-item")];
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        if (!items.length) return;
        activeSuggestionIndex = event.key === "ArrowDown"
          ? (activeSuggestionIndex + 1) % items.length
          : (activeSuggestionIndex - 1 + items.length) % items.length;
        items.forEach((item, index) => {
          const active = index === activeSuggestionIndex;
          item.classList.toggle("is-active", active);
          item.setAttribute("aria-selected", String(active));
        });
        items[activeSuggestionIndex].scrollIntoView({ block: "nearest" });
      } else if (event.key === "Escape") {
        closeSuggestions();
      }
    });
    document.addEventListener("click", (event) => {
      if (!input.contains(event.target) && !suggestions.contains(event.target)) closeSuggestions();
    });

    function matchesFromVisibleItems(items) {
      return items.map((item) => allFacultyById(item.dataset.facultyId)).filter(Boolean);
    }

    function allFacultyById(id) {
      return loadFacultyPool().find((faculty) => String(faculty.id) === String(id));
    }

    renderSelectedFaculty();
    loadFacultyPool();
    updateAllReadinessChecks();
  }

  function addFacultyChip(facultyObj) {
    if (!facultyObj || !facultyObj.name) return;
    if (state.facultyInCharge && isSameFaculty(state.facultyInCharge, facultyObj)) {
      const duplicateHint = document.getElementById("facultyDuplicateHint");
      if (duplicateHint) {
        duplicateHint.textContent = "This faculty member is already selected as Faculty In Charge.";
        duplicateHint.hidden = false;
      }
      return;
    }
    if (state.participatingFaculty.some((f) => f.name.toLowerCase() === facultyObj.name.toLowerCase())) {
      return;
    }
    state.participatingFaculty.push(facultyObj);
    state.dirty = true;
    const duplicateHint = document.getElementById("facultyDuplicateHint");
    if (duplicateHint) duplicateHint.hidden = true;
    renderFacultyChipsList();
    const inChargeInput = document.getElementById("facultyInChargeSearchInput");
    if (inChargeInput) inChargeInput.dispatchEvent(new Event("faculty-pool-updated"));
    updateAllReadinessChecks();
    updateLivePreview();
  }

  function removeFacultyChip(index) {
    state.participatingFaculty.splice(index, 1);
    state.dirty = true;
    const duplicateHint = document.getElementById("facultyDuplicateHint");
    if (duplicateHint) duplicateHint.hidden = true;
    renderFacultyChipsList();
    const inChargeInput = document.getElementById("facultyInChargeSearchInput");
    if (inChargeInput) inChargeInput.dispatchEvent(new Event("faculty-pool-updated"));
    updateAllReadinessChecks();
    updateLivePreview();
  }

  function renderFacultyChipsList() {
    const list = document.getElementById("facultyChipsList");
    if (!list) return;

    list.innerHTML = state.participatingFaculty.map((f, idx) => `
      <div class="ce-chip" data-chip-index="${idx}">
        <span class="ce-chip-label">${escapeHTML(f.name)}</span>
        <button type="button" class="ce-chip-remove" aria-label="Remove ${escapeHTML(f.name)}" data-remove-idx="${idx}">✕</button>
      </div>
    `).join("");

    list.querySelectorAll(".ce-chip-remove").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        removeFacultyChip(parseInt(btn.dataset.removeIdx, 10));
      });
    });
  }

  function normalizeTargetSections(value) {
    const entries = Array.isArray(value)
      ? value
      : value
        ? String(value).split(/[,\n]/)
        : [];
    const seen = new Set();
    return entries
      .map((section) => String(section || "").trim())
      .filter((section) => {
        const key = section.toLowerCase();
        if (!key || key === "all" || /^all\s+sections?$/.test(key) || seen.has(key)) return false;
        seen.add(key);
        return true;
      });
  }

  function syncTargetSectionControlFromState() {
    state.targetSections = normalizeTargetSections(state.targetSections);
    const mode = document.getElementById("targetSectionsMode");
    const customWrap = document.getElementById("targetSectionsCustomWrap");
    const input = document.getElementById("targetSections");
    const hasSpecificSections = state.targetSections.length > 0;
    if (mode) mode.value = hasSpecificSections ? "others" : "all";
    if (customWrap) customWrap.hidden = !hasSpecificSections;
    if (!hasSpecificSections && input) input.value = "";
    renderTargetSectionTags();
  }

  function renderTargetSectionTags() {
    const list = document.getElementById("targetSectionsList");
    if (!list) return;

    list.innerHTML = state.targetSections.map((section, index) => `
      <div class="ce-chip" data-section-index="${index}">
        <span class="ce-chip-label">${escapeHTML(section)}</span>
        <button type="button" class="ce-chip-remove" aria-label="Remove section ${escapeHTML(section)}" data-remove-section-idx="${index}">✕</button>
      </div>
    `).join("");

    list.querySelectorAll(".ce-chip-remove").forEach((button) => {
      button.addEventListener("click", (event) => {
        event.stopPropagation();
        const index = Number(button.dataset.removeSectionIdx);
        if (!Number.isInteger(index) || index < 0 || index >= state.targetSections.length) return;
        state.targetSections.splice(index, 1);
        state.dirty = true;
        clearFieldError("targetSections");
        renderTargetSectionTags();
        updateLivePreview();
      });
    });
  }

  function addTargetSectionTags(value) {
    const sections = String(value || "")
      .split(/[,\n]/)
      .map((section) => section.trim())
      .filter(Boolean);
    let added = false;
    sections.forEach((section) => {
      if (state.targetSections.some((existing) => existing.toLowerCase() === section.toLowerCase())) return;
      state.targetSections.push(section);
      added = true;
    });
    if (added) {
      state.dirty = true;
      clearFieldError("targetSections");
      renderTargetSectionTags();
      updateLivePreview();
    }
    return added;
  }

  // Helper to render partner organizations list
  function renderPartnerOrgList() {
    const list = document.getElementById("partnerOrgList");
    if (!list) return;

    if (!state.partnerOrganizations || state.partnerOrganizations.length === 0) {
      list.innerHTML = "";
      return;
    }

    list.innerHTML = state.partnerOrganizations.map((org) => {
      const initial = (org.name || "P").charAt(0).toUpperCase();
      const currentRole = org.role || "Co-Organizer";
      return `
        <div class="ce-partner-item" data-partner-id="${escapeHTML(org.id)}">
          <div class="ce-partner-info">
            <div class="ce-partner-avatar">${escapeHTML(initial)}</div>
            <div class="ce-partner-texts">
              <span class="ce-partner-name">${escapeHTML(org.name)}</span>
              <span class="ce-partner-subtitle-text">${escapeHTML(org.subtitle || "")}</span>
            </div>
          </div>
          <div class="ce-partner-actions">
            <select class="ce-partner-item-role" data-partner-id="${escapeHTML(org.id)}" aria-label="Change role for ${escapeHTML(org.name)}">
              <option value="Co-Organizer" ${currentRole === "Co-Organizer" ? "selected" : ""}>Co-Organizer</option>
              <option value="Sponsor" ${currentRole === "Sponsor" ? "selected" : ""}>Sponsor</option>
              <option value="Partner" ${currentRole === "Partner" ? "selected" : ""}>Partner</option>
            </select>
            <button type="button" class="ce-partner-remove-btn" data-partner-id="${escapeHTML(org.id)}" aria-label="Remove ${escapeHTML(org.name)}">✕</button>
          </div>
        </div>
      `;
    }).join("");

    list.querySelectorAll(".ce-partner-item-role").forEach((select) => {
      select.addEventListener("change", (e) => {
        const id = select.dataset.partnerId;
        const targetOrg = state.partnerOrganizations.find((o) => o.id === id);
        if (targetOrg) {
          targetOrg.role = e.target.value;
          state.dirty = true;
        }
      });
    });

  }

  // Helper to render external guests list
  function renderExternalGuestCards() {
    const list = document.getElementById("externalGuestsList");
    if (!list) return;

    if (!state.externalGuests || state.externalGuests.length === 0) {
      list.innerHTML = "";
      updateOutsideGuestsStatus();
      return;
    }

    list.innerHTML = state.externalGuests.map((guest, idx) => `
      <div class="ce-guest-card" data-guest-idx="${idx}">
        <div class="ce-guest-card-header">
          <h4 class="ce-guest-card-title">Guest ${idx + 1}</h4>
          <button type="button" class="ce-guest-remove-btn" data-guest-idx="${idx}" aria-label="Remove Guest ${idx + 1}">✕</button>
        </div>
        <div class="ce-guest-card-grid">
          <div class="ce-field">
            <label class="ce-label">Full name <span class="ce-req" style="color:#dc2626;">*</span></label>
            <input type="text" class="ce-guest-input ce-guest-name" data-guest-idx="${idx}" value="${escapeHTML(guest.name || "")}" placeholder="" maxlength="100" required>
          </div>
          <div class="ce-field">
            <label class="ce-label">Organization / company</label>
            <input type="text" class="ce-guest-input ce-guest-org" data-guest-idx="${idx}" value="${escapeHTML(guest.organization || "")}" placeholder="Affiliation" maxlength="100">
          </div>
          <div class="ce-field">
            <label class="ce-label">Email / contact</label>
            <input type="text" class="ce-guest-input ce-guest-email" data-guest-idx="${idx}" value="${escapeHTML(guest.email || "")}" placeholder="Email or phone number" maxlength="100" required>
          </div>
          <div class="ce-field">
            <label class="ce-label">Role / topic</label>
            <input type="text" class="ce-guest-input ce-guest-role" data-guest-idx="${idx}" value="${escapeHTML(guest.role || "")}" placeholder="Keynote speaker, judge..." maxlength="50" required>
          </div>
          <div class="ce-field ce-field--full" style="grid-column: span 2;">
            <label class="ce-label">Guest access needs</label>
            <textarea class="ce-guest-input ce-guest-access" data-guest-idx="${idx}" rows="2" maxlength="500" placeholder="Visitor access, equipment, parking, etc.">${escapeHTML(guest.accessNeeds || "")}</textarea>
          </div>
        </div>
      </div>
    `).join("");

    list.querySelectorAll(".ce-guest-remove-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = parseInt(btn.dataset.guestIdx, 10);
        if (!isNaN(idx) && idx >= 0 && idx < state.externalGuests.length) {
          state.externalGuests.splice(idx, 1);
          state.dirty = true;
          renderExternalGuestCards();
        }
      });
    });

    list.querySelectorAll(".ce-guest-name").forEach((input) => {
      input.addEventListener("input", (e) => {
        const idx = parseInt(input.dataset.guestIdx, 10);
        if (state.externalGuests[idx]) {
          state.externalGuests[idx].name = e.target.value;
          state.dirty = true;
        }
      });
    });

    list.querySelectorAll(".ce-guest-org").forEach((input) => {
      input.addEventListener("input", (e) => {
        const idx = parseInt(input.dataset.guestIdx, 10);
        if (state.externalGuests[idx]) {
          state.externalGuests[idx].organization = e.target.value;
          state.dirty = true;
        }
      });
    });

    list.querySelectorAll(".ce-guest-email").forEach((input) => {
      input.addEventListener("input", (e) => {
        const idx = parseInt(input.dataset.guestIdx, 10);
        if (state.externalGuests[idx]) {
          state.externalGuests[idx].email = e.target.value;
          state.dirty = true;
        }
      });
    });

    list.querySelectorAll(".ce-guest-role").forEach((input) => {
      input.addEventListener("input", (e) => {
        const idx = parseInt(input.dataset.guestIdx, 10);
        if (state.externalGuests[idx]) {
          state.externalGuests[idx].role = e.target.value;
          state.dirty = true;
        }
      });
    });

    list.querySelectorAll(".ce-guest-access").forEach((input) => {
      input.addEventListener("input", (e) => {
        const idx = parseInt(input.dataset.guestIdx, 10);
        if (state.externalGuests[idx]) {
          state.externalGuests[idx].accessNeeds = e.target.value;
          state.dirty = true;
        }
      });
    });

    updateOutsideGuestsStatus();
  }

  function updateOutsideGuestsStatus() {
    const hasExternal = Boolean(state.externalGuests && state.externalGuests.length > 0);
    state.outsideGuests = hasExternal;
    const outsideCheckbox = document.getElementById("outsideGuests");
    if (outsideCheckbox) {
      outsideCheckbox.checked = hasExternal;
    }
  }

  function setupAudienceAndCollaboration() {
    const targetAudienceSelect = document.getElementById("targetAudience");
    const targetAudienceDetails = document.getElementById("targetAudienceDetails");
    const targetSectionsMode = document.getElementById("targetSectionsMode");
    const targetSectionsCustomWrap = document.getElementById("targetSectionsCustomWrap");
    const targetSectionsInput = document.getElementById("targetSections");
    const attendanceRequirementSelect = document.getElementById("attendanceRequirement");
    const attendanceHighlyEncouraged = document.getElementById("attendanceHighlyEncouraged");
    const highlyEncouragedYearInputs = [
      ...document.querySelectorAll(".ce-highly-encouraged-year"),
    ];
    const syncTargetAudienceDetailsVisibility = () => {
      if (!targetAudienceDetails) return;
      const participation = normalizeAttendanceRequirement(attendanceRequirementSelect?.value);
      targetAudienceDetails.hidden =
        targetAudienceSelect?.value === "Open to All" && participation !== "required";
    };
    const syncParticipationRequirementLock = () => {
      const optionalOption = attendanceRequirementSelect?.querySelector(
        'option[value="optional"]',
      );
      if (optionalOption) optionalOption.disabled = false;
      state.attendanceRequirement =
        normalizeAttendanceRequirement(attendanceRequirementSelect?.value) || "optional";
      return false;
    };
    if (attendanceRequirementSelect) {
      state.attendanceRequirement =
        normalizeAttendanceRequirement(attendanceRequirementSelect.value) || "optional";
      attendanceRequirementSelect.value = state.attendanceRequirement;
      attendanceRequirementSelect.addEventListener("change", () => {
        syncParticipationRequirementLock();
        state.attendanceRequirement =
          normalizeAttendanceRequirement(attendanceRequirementSelect.value) || "optional";
        state.dirty = true;
        clearFieldError("attendanceRequirement");
        syncTargetAudienceDetailsVisibility();
        updateAudienceControls();
        syncHighlyEncouragedYearLevels();
        updateLivePreview();
        updateAllReadinessChecks();
      });
    }
    attendanceHighlyEncouraged?.addEventListener("change", () => {
      state.attendanceHighlyEncouraged = attendanceHighlyEncouraged.checked;
      syncHighlyEncouragedYearLevels();
      state.dirty = true;
      clearFieldError("highlyEncouragedYearLevels");
      updateLivePreview();
      updateAllReadinessChecks();
    });
    highlyEncouragedYearInputs.forEach((input) => {
      input.addEventListener("change", () => {
        syncHighlyEncouragedYearLevels();
        state.dirty = true;
        clearFieldError("highlyEncouragedYearLevels");
        updateLivePreview();
        updateAllReadinessChecks();
      });
    });
    syncTargetSectionControlFromState();
    if (targetSectionsMode) {
      targetSectionsMode.addEventListener("change", () => {
        const useSpecificSections = targetSectionsMode.value === "others";
        if (targetSectionsCustomWrap) targetSectionsCustomWrap.hidden = !useSpecificSections;
        if (!useSpecificSections) {
          state.targetSections = [];
          if (targetSectionsInput) targetSectionsInput.value = "";
          renderTargetSectionTags();
          clearFieldError("targetSections");
        }
        state.dirty = true;
        updateLivePreview();
        updateAllReadinessChecks();
      });
    }
    if (targetSectionsInput) {
      const commitTargetSections = () => {
        if (!targetSectionsInput.value.trim()) return;
        addTargetSectionTags(targetSectionsInput.value);
        targetSectionsInput.value = "";
      };
      targetSectionsInput.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === ",") {
          event.preventDefault();
          commitTargetSections();
        }
      });
      targetSectionsInput.addEventListener("input", () => {
        if (/[,\n]/.test(targetSectionsInput.value)) commitTargetSections();
      });
      targetSectionsInput.addEventListener("blur", commitTargetSections);
    }
    if (targetAudienceSelect) {
      state.targetAudience = normalizeTargetAudience(state.targetAudience || targetAudienceSelect.value);
      targetAudienceSelect.value = state.targetAudience;
    }

    const isCollabCheckbox = document.getElementById("isCollaboration");
    const partnerBody = document.getElementById("partnerBody");
    const departmentInputs = [...document.querySelectorAll(".ce-target-department")];
    let previousDepartmentSelection = null;
    let lastAudience = "";
    function syncTargetOrganizationsToPartners(organizations) {
      let changed = false;
      const currentPartners = Array.isArray(state.partnerOrganizations)
        ? state.partnerOrganizations
        : [];
      const seen = new Set();
      state.partnerOrganizations = currentPartners.filter((organization) => {
        const code = getCanonicalOrganizationCode(organization);
        if (!code) return true;
        if (seen.has(code)) {
          changed = true;
          return false;
        }
        seen.add(code);
        return true;
      });

      organizations.forEach((value) => {
        const code = getCanonicalOrganizationCode(value);
        if (!code) return;
        const existingIndex = state.partnerOrganizations.findIndex(
          (organization) => getCanonicalOrganizationCode(organization) === code,
        );
        const organizationInfo = getCanonicalPartnerOrganization(code) ||
          [...configuredOrganizationRecords, ...partnerOrgsPool].find(
            (organization) => getCanonicalOrganizationCode(organization) === code,
          );
        if (existingIndex >= 0) {
          const existing = state.partnerOrganizations[existingIndex];
          const role = typeof existing === "object" && existing?.role
            ? existing.role
            : "Co-Organizer";
          if (typeof existing === "string" || !existing?.role) changed = true;
          state.partnerOrganizations[existingIndex] = {
            id: organizationInfo?.id || existing?.id || code.toLowerCase(),
            name: organizationInfo?.name || existing?.name || code,
            subtitle: organizationInfo?.subtitle || existing?.subtitle || "",
            role,
          };
          return;
        }
        state.partnerOrganizations.push({
          id: organizationInfo?.id || code.toLowerCase(),
          name: organizationInfo?.name || code,
          subtitle: organizationInfo?.subtitle || "",
          role: "Co-Organizer",
        });
        changed = true;
      });

      if (!changed) return;
      state.isCollaboration = true;
      state.dirty = true;
      if (isCollabCheckbox) isCollabCheckbox.checked = true;
      if (partnerBody) partnerBody.style.display = "";
      renderPartnerOrgList();
    }

    function updateAudienceControls() {
      state.targetAudience = normalizeTargetAudience(targetAudienceSelect?.value);
      const needsAudienceDetails = state.targetAudience !== "Open to All" ||
        normalizeAttendanceRequirement(attendanceRequirementSelect?.value) === "required";
      if (targetAudienceDetails) targetAudienceDetails.hidden = !needsAudienceDetails;

      const organizationMembersOnly = state.targetAudience === "Organization Members Only";
      const organizerOrganization = isOrganizerPage
        ? getCanonicalOrganizationCode(organizerOrganizationIdentifier)
        : "";
      if (organizerOrganization) {
        ensureTargetOrganizationOption(organizerOrganization);
      }
      (state.partnerOrganizations || []).forEach((organization) => {
        const code = getCanonicalOrganizationCode(organization);
        if (!code) return;
        ensureTargetOrganizationOption(code);
        const partnerInput = [...document.querySelectorAll(".ce-target-organization")]
          .find((input) => getCanonicalOrganizationCode(input.value) === code);
        if (partnerInput) partnerInput.checked = true;
      });
      const organizationInputs = [...document.querySelectorAll(".ce-target-organization")];
      if (organizationMembersOnly && isOrganizerPage) {
        if (lastAudience !== "Organization Members Only") {
          previousOrganizationOnlyTargetOrganizations = organizationInputs
            .filter((input) => input.checked)
            .map((input) => input.value);
        }
        organizationInputs.forEach((input) => {
          input.checked = Boolean(organizerOrganization) &&
            getCanonicalOrganizationCode(input.value) === organizerOrganization;
          input.disabled = true;
        });
      } else {
        if (lastAudience === "Organization Members Only" &&
            Array.isArray(previousOrganizationOnlyTargetOrganizations)) {
          const previousOrganizations = new Set(
            previousOrganizationOnlyTargetOrganizations.map(getCanonicalOrganizationCode),
          );
          organizationInputs.forEach((input) => {
            input.checked = previousOrganizations.has(getCanonicalOrganizationCode(input.value));
            input.disabled = false;
          });
          previousOrganizationOnlyTargetOrganizations = null;
        } else {
          organizationInputs.forEach((input) => {
            input.disabled = false;
          });
        }
      }
      organizationInputs.forEach((input) => {
        const isOrganizerOrganization = Boolean(organizerOrganization) &&
          getCanonicalOrganizationCode(input.value) === organizerOrganization;
        if (isOrganizerOrganization) {
          input.checked = true;
          input.disabled = true;
        }
        input.closest("label")?.classList.toggle("is-disabled", input.disabled);
      });

      if (organizationMembersOnly) {
        if (lastAudience !== "Organization Members Only") {
          previousDepartmentSelection = departmentInputs
            .filter((input) => input.checked)
            .map((input) => input.value);
        }
        const organizingDepartments = getAssociatedOrganizationDepartments();
        departmentInputs.forEach((input) => {
          if (organizingDepartments.has(input.value)) {
            if (state.partnerOrganizations.some(
              (organization) => getPartnerOrganizationDepartment(organization) === input.value,
            ) && input.value !== getOrganizingDepartment()) {
              autoPartnerTargetDepartments.add(input.value);
            }
            input.checked = true;
          } else if (autoPartnerTargetDepartments.has(input.value)) {
            input.checked = false;
            autoPartnerTargetDepartments.delete(input.value);
          }
          input.disabled = true;
        });
      } else {
        if (lastAudience === "Organization Members Only" && previousDepartmentSelection) {
          departmentInputs.forEach((input) => {
            input.checked = previousDepartmentSelection.includes(input.value);
          });
        }
        departmentInputs.forEach((input) => {
          input.disabled = false;
        });
        previousDepartmentSelection = null;
      }

      if (organizationMembersOnly) {
        if (lastAudience !== "Organization Members Only") {
          previousOrganizationOnlyPartnerOrganizations = (state.partnerOrganizations || [])
            .map((organization) =>
              organization && typeof organization === "object"
                ? { ...organization }
                : organization,
            );
        }
        if (state.isCollaboration || (state.partnerOrganizations || []).length) {
          state.dirty = true;
        }
        state.isCollaboration = false;
        state.partnerOrganizations = [];
        renderPartnerOrgList();
        if (isCollabCheckbox) {
          isCollabCheckbox.checked = false;
          isCollabCheckbox.disabled = true;
        }
      } else {
        if (lastAudience === "Organization Members Only" &&
            Array.isArray(previousOrganizationOnlyPartnerOrganizations)) {
          state.partnerOrganizations = previousOrganizationOnlyPartnerOrganizations;
          previousOrganizationOnlyPartnerOrganizations = null;
          renderPartnerOrgList();
        }
        if (isCollabCheckbox) isCollabCheckbox.disabled = false;
      }

      const organizations = organizationInputs
        .filter((input) => input.checked)
        .map((input) => getCanonicalOrganizationCode(input.value))
        .filter(Boolean);
      if (state.targetAudience === "Mixed Audience") {
        syncTargetOrganizationsToPartners(organizations.filter(
          (organization) => organization !== organizerOrganization,
        ));
      }
      syncPartnerTargetDepartments();
      const departments = departmentInputs
        .filter((input) => input.checked)
        .map((input) => input.value);
      const yearLevels = [...document.querySelectorAll(".ce-target-year:checked")]
        .map((input) => input.value);
      state.targetDepartments = needsAudienceDetails ? departments : [];
      state.targetOrganizations = needsAudienceDetails ? organizations : [];
      state.targetYearLevels = needsAudienceDetails ? yearLevels : [];
      if (!needsAudienceDetails) {
        state.targetSections = [];
        if (targetSectionsMode) targetSectionsMode.value = "all";
        if (targetSectionsCustomWrap) targetSectionsCustomWrap.hidden = true;
        if (targetSectionsInput) targetSectionsInput.value = "";
        renderTargetSectionTags();
      }
      const allYears = document.getElementById("targetAllYears");
      if (allYears) allYears.checked = yearLevels.length === 0;
      const legacyYearField = document.getElementById("targetYear");
      if (legacyYearField) legacyYearField.value = needsAudienceDetails
        ? yearLevels.join(", ") || "All Levels"
        : "All Levels";
      syncParticipationRequirementLock();
      syncTargetAudienceDetailsVisibility();
      syncHighlyEncouragedYearLevels();

      if (state.targetAudience === "Mixed Audience" && isCollabCheckbox && !isCollabCheckbox.checked) {
        isCollabCheckbox.checked = true;
        state.isCollaboration = true;
      }
      if (isCollabCheckbox && partnerBody) {
        partnerBody.style.display = isCollabCheckbox.checked ? "" : "none";
      }
      updateOutsideGuestsStatus();
      lastAudience = state.targetAudience;
    }

    if (targetAudienceSelect) {
      targetAudienceSelect.addEventListener("change", () => {
        state.dirty = true;
        clearFieldError("targetDepartments");
        updateAudienceControls();
      });
    }
    document.querySelectorAll(".ce-target-department, .ce-target-year, #targetAllYears")
      .forEach((input) => {
        input.addEventListener("change", () => {
          if (input.id === "targetAllYears" && input.checked) {
            document.querySelectorAll(".ce-target-year").forEach((yearInput) => {
              yearInput.checked = false;
            });
          } else if (input.classList.contains("ce-target-year") && input.checked) {
            const allYears = document.getElementById("targetAllYears");
            if (allYears) allYears.checked = false;
          }
          state.dirty = true;
          updateAudienceControls();
        });
      });
    document.getElementById("targetAudienceDetails")?.addEventListener("change", (event) => {
      if (!event.target.classList?.contains("ce-target-organization")) return;
      state.dirty = true;
      updateAudienceControls();
    });
    if (isCollabCheckbox) {
      isCollabCheckbox.checked = Boolean(state.isCollaboration);
      if (partnerBody) {
        partnerBody.style.display = isCollabCheckbox.checked ? "" : "none";
      }
      isCollabCheckbox.addEventListener("change", (e) => {
        if (state.targetAudience === "Organization Members Only") {
          e.target.checked = false;
          state.isCollaboration = false;
          return;
        }
        if (state.targetAudience === "Mixed Audience" && !e.target.checked) {
          e.target.checked = true;
          state.isCollaboration = true;
          return;
        }
        state.isCollaboration = Boolean(e.target.checked);
        state.dirty = true;
        if (partnerBody) {
          partnerBody.style.display = state.isCollaboration ? "" : "none";
        }
      });
    }

    const btnAddPartner = document.getElementById("btnAddPartner");
    const partnerOrgSelect = document.getElementById("partnerOrgSelect");
    const partnerRoleSelect = document.getElementById("partnerRoleSelect");
    const partnerList = document.getElementById("partnerOrgList");
    partnerList?.addEventListener("click", (event) => {
      const eventTarget = event.target instanceof Element
        ? event.target
        : event.target?.parentElement;
      const removeButton = eventTarget?.closest(".ce-partner-remove-btn");
      if (!removeButton || !partnerList.contains(removeButton)) return;

      const partnerItem = removeButton.closest(".ce-partner-item");
      const partnerId = partnerItem?.dataset.partnerId || removeButton.dataset.partnerId;
      const partnerName = partnerItem?.querySelector(".ce-partner-name")?.textContent || "";
      const partnerIdentifier = partnerId && partnerId !== "undefined"
        ? partnerId
        : partnerName;
      const targetOrganizationCode = getCanonicalOrganizationCode(partnerIdentifier);
      if (!targetOrganizationCode) return;

      state.partnerOrganizations = state.partnerOrganizations.filter((organization) =>
        getCanonicalOrganizationCode(organization) !== targetOrganizationCode,
      );
      const organizerOrganization = isOrganizerPage
        ? getCanonicalOrganizationCode(organizerOrganizationIdentifier)
        : "";
      const targetOrganizationInput = [...document.querySelectorAll(".ce-target-organization")]
        .find((input) =>
          getCanonicalOrganizationCode(input.value) === targetOrganizationCode,
        );

      if (targetOrganizationInput) {
        const isOrganizerOrganization = targetOrganizationCode === organizerOrganization;
        targetOrganizationInput.checked = isOrganizerOrganization;
        targetOrganizationInput.dispatchEvent(new Event("change", { bubbles: true }));
      } else {
        updateAudienceControls();
      }

      state.dirty = true;
      renderPartnerOrgList();
      renderPartnerOrgSelectOptions();
    });
    if (btnAddPartner && partnerOrgSelect) {
      btnAddPartner.addEventListener("click", () => {
        const orgInfo = getCanonicalPartnerOrganization(partnerOrgSelect.value);
        if (!orgInfo) return;
        const selectedId = orgInfo.id;

        const role = partnerRoleSelect?.value || "Co-Organizer";
        const existing = state.partnerOrganizations.find(
          (organization) =>
            getCanonicalPartnerOrganization(organization.id || organization.name)?.id === selectedId,
        );
        if (existing) {
          existing.id = orgInfo.id;
          existing.name = orgInfo.name;
          existing.subtitle = orgInfo.subtitle;
          existing.role = role;
        } else {
          state.partnerOrganizations.push({
            id: orgInfo.id,
            name: orgInfo.name,
            subtitle: orgInfo.subtitle,
            role,
          });
        }
        const targetOrganizationCode = getCanonicalOrganizationCode(orgInfo);
        if (targetOrganizationCode) {
          ensureTargetOrganizationOption(targetOrganizationCode);
          const targetOrganizationInput = [...document.querySelectorAll(".ce-target-organization")]
            .find((input) =>
              getCanonicalOrganizationCode(input.value) === targetOrganizationCode,
            );
          if (targetOrganizationInput) {
            targetOrganizationInput.checked = true;
            targetOrganizationInput.dispatchEvent(new Event("change", { bubbles: true }));
          }
        }
        syncPartnerTargetDepartments();
        state.dirty = true;
        partnerOrgSelect.value = "";
        renderPartnerOrgList();
      });
    }

    const collabNotes = document.getElementById("collaborationNotes");
    if (collabNotes) {
      if (state.collaborationNotes) {
        collabNotes.value = state.collaborationNotes;
      }
      collabNotes.addEventListener("input", (e) => {
        state.collaborationNotes = e.target.value;
        state.dirty = true;
      });
    }

    const btnAddGuest = document.getElementById("btnAddGuest");
    if (btnAddGuest) {
      btnAddGuest.addEventListener("click", () => {
        state.externalGuests.push({
          id: `guest-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          name: "",
          organization: "",
          email: "",
          role: "",
          accessNeeds: "",
        });
        state.dirty = true;
        renderExternalGuestCards();
        const inputs = document.querySelectorAll("#externalGuestsList .ce-guest-name");
        if (inputs.length > 0) {
          inputs[inputs.length - 1].focus();
        }
      });
    }

    refreshAudienceControls = updateAudienceControls;
    renderPartnerOrgList();
    renderExternalGuestCards();
    updateAudienceControls();
  }

  function collectExternalGuests() {
    const list = document.querySelectorAll("#externalGuestsList .ce-guest-card");
    if (!list || list.length === 0) return [...state.externalGuests];
    const results = [];
    list.forEach((card, idx) => {
      const name = card.querySelector(".ce-guest-name")?.value.trim() || "";
      const org = card.querySelector(".ce-guest-org")?.value.trim() || "";
      const email = card.querySelector(".ce-guest-email")?.value.trim() || "";
      const role = card.querySelector(".ce-guest-role")?.value.trim() || "";
      const access = card.querySelector(".ce-guest-access")?.value.trim() || "";
      results.push({
        id: state.externalGuests[idx]?.id || `guest-${idx + 1}`,
        name,
        organization: org,
        email,
        role,
        accessNeeds: access,
      });
    });
    state.externalGuests = results;
    return results;
  }

  function renderAdminDocuments() {
    const container = document.getElementById("adminDocsList");
    if (!container) return;
    proposalDocumentUploader = createDocumentUploadSlots({
      container,
      documents: state.adminDocuments,
      onChange: (documents) => {
        state.adminDocuments = documents;
        state.dirty = true;
        updateAllReadinessChecks();
      },
    });
    const participantContainer = document.getElementById("participantDocsUploader");
    if (participantContainer) {
      participantDocumentUploader = createOptionalDocumentUploader({
        container: participantContainer,
        documents: state.participantDocs,
        onChange: (documents) => {
          state.participantDocs = documents;
          state.dirty = true;
        },
      });
    }
  }

  // 25. Reusable Drag & Drop File Upload Component
  const dropzoneInstances = new Map();

  function setupDropzone(configOrKey, dropzoneId, inputId, legacyIsRequired) {
    let config = {};
    if (typeof configOrKey === "string") {
      // Backward compatibility signature: (stateKey, dropzoneId, inputId, legacyIsRequired)
      config = {
        stateKey: configOrKey,
        dropzoneId,
        inputId,
        errorId: `error-${configOrKey}`,
        isRequired: Boolean(legacyIsRequired),
        reqMsgId: configOrKey === "approvalDocs" ? "reqMsgApproval" : null,
        reqStarId: configOrKey === "approvalDocs" ? "reqStarApproval" : null,
        maxFiles: 5,
        maxSizeBytes: 10 * 1024 * 1024,
        helperText: configOrKey === "approvalDocs"
          ? "Letter of request, activity approval, endorsements (min 1 required)"
          : "PDF, DOC, DOCX, JPG, PNG up to 10MB (max 5)",
      };
    } else {
      config = { ...configOrKey };
    }

    const {
      stateKey,
      dropzoneId: zId,
      inputId: inId,
      errorId,
      isRequired = false,
      reqMsgId = null,
      reqStarId = null,
      maxFiles = 5,
      maxSizeBytes = 10 * 1024 * 1024,
      allowedExtensions = [".pdf", ".doc", ".docx", ".jpg", ".jpeg", ".png"],
      helperText = "PDF, DOC, DOCX, JPG, PNG up to 10MB (max 5)",
    } = config;

    const zone = document.getElementById(zId);
    const input = document.getElementById(inId);
    const errorEl = document.getElementById(errorId);
    const reqMsgEl = reqMsgId ? document.getElementById(reqMsgId) : null;
    const reqStarEl = reqStarId ? document.getElementById(reqStarId) : null;
    const wrapEl = document.getElementById(`wrap-${stateKey}`);

    if (!zone || !input) return null;

    function getFiles() {
      if (!Array.isArray(state[stateKey])) {
        state[stateKey] = [];
      }
      return state[stateKey];
    }

    function setInlineError(msg) {
      if (errorEl) {
        errorEl.textContent = msg;
        errorEl.hidden = false;
      }
    }

    function clearInlineError() {
      if (errorEl) {
        errorEl.textContent = "";
        errorEl.hidden = true;
      }
      if (wrapEl) wrapEl.classList.remove("has-error");
      if (wrapEl) {
        wrapEl.querySelectorAll(":scope > .ce-hint").forEach((hint) => {
          if (hint.dataset.normalHelper) hint.textContent = hint.dataset.normalHelper;
          hint.classList.remove("ce-error-hint");
        });
      }
      zone.classList.remove("has-error");
    }

    function updateRequiredIndicators() {
      if (!isRequired) return;
      const count = getFiles().length;
      const hasFiles = count >= 1;
      if (reqMsgEl) {
        reqMsgEl.hidden = hasFiles;
        reqMsgEl.style.display = hasFiles ? "none" : "block";
      }
      if (reqStarEl) {
        reqStarEl.hidden = hasFiles;
        reqStarEl.style.display = hasFiles ? "none" : "inline";
      }
    }

    function render() {
      updateRequiredIndicators();
      const files = getFiles();
      if (files.length === 0) {
        renderEmpty();
      } else {
        renderPopulated(files);
      }
    }

    function renderEmpty() {
      zone.classList.remove("has-files");
      zone.setAttribute("tabindex", "0");
      zone.setAttribute("role", "button");
      zone.setAttribute("aria-label", isRequired ? "Upload approval documents" : "Upload participant documents");

      zone.innerHTML = `
        <div class="ce-dropzone-empty">
          <svg class="ce-dropzone-icon" width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
            <polyline points="17 8 12 3 7 8"/>
            <line x1="12" y1="3" x2="12" y2="15"/>
          </svg>
          <p class="ce-dropzone-text"><strong>Drag & drop</strong> or <span class="ce-link-browse">browse files</span></p>
          <p class="ce-dropzone-subtext">${escapeHTML(helperText)}</p>
        </div>
      `;

      const emptyArea = zone.querySelector(".ce-dropzone-empty");
      if (emptyArea) {
        emptyArea.addEventListener("click", () => {
          input.click();
        });
      }
    }

    function renderPopulated(files) {
      zone.classList.add("has-files");
      zone.removeAttribute("role");
      zone.removeAttribute("tabindex");

      const isMax = files.length >= maxFiles;
      const counterText = `${files.length} / ${maxFiles} files`;

      zone.innerHTML = `
        <div class="ce-dropzone-populated">
          <div class="ce-dropzone-header">
            <span class="ce-dropzone-counter ${isMax ? 'is-max' : ''}">
              ${counterText}${isMax ? ' (Maximum reached)' : ''}
            </span>
            ${!isMax ? '<span class="ce-dropzone-drag-hint">Drag & drop to add more</span>' : ''}
          </div>

          <div class="ce-files-inside-list" role="list">
            ${files.map((file) => renderRowHtml(file)).join("")}
          </div>

          <div class="ce-dropzone-actions">
            <button type="button"
                    class="ce-btn-add-more"
                    ${isMax ? 'disabled aria-disabled="true" style="display: none;"' : ''}
                    aria-label="Add more files">
              <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                <path d="M8 2a.75.75 0 0 1 .75.75v4.5h4.5a.75.75 0 0 1 0 1.5h-4.5v4.5a.75.75 0 0 1-1.5 0v-4.5h-4.5a.75.75 0 0 1 0-1.5h4.5v-4.5A.75.75 0 0 1 8 2z"/>
              </svg>
              <span>+ Add more</span>
            </button>
          </div>
        </div>
      `;

      const addMoreBtn = zone.querySelector(".ce-btn-add-more");
      if (addMoreBtn && !isMax) {
        addMoreBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          input.click();
        });
      }

      zone.querySelectorAll(".ce-file-remove").forEach((btn) => {
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          const removeId = btn.dataset.removeId;
          removeFile(removeId);
        });
      });

      zone.querySelectorAll(".ce-file-retry-btn").forEach((btn) => {
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          const retryId = btn.dataset.retryId;
          retryFile(retryId);
        });
      });
    }

    function renderRowHtml(file) {
      const isImg = file.type === "JPG" || file.type === "JPEG" || file.type === "PNG" ||
        (file.mime && file.mime.startsWith("image/")) ||
        (file.thumbnail && file.thumbnail.length > 0);

      let preview = "";
      if (isImg && file.thumbnail) {
        preview = `<img class="ce-file-thumb" src="${file.thumbnail}" alt="" />`;
      } else if (isImg) {
        preview = `
          <span class="ce-file-badge ce-file-badge-image" title="Image file" aria-hidden="true">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <rect x="3" y="3" width="18" height="18" rx="2" ry="2"/>
              <circle cx="8.5" cy="8.5" r="1.5"/>
              <polyline points="21 15 16 10 5 21"/>
            </svg>
          </span>`;
      } else if (file.type === "PDF") {
        preview = `
          <span class="ce-file-badge ce-file-badge-pdf" title="PDF document" aria-hidden="true">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>
              <polyline points="14 2 14 8 20 8"/>
            </svg>
            PDF
          </span>`;
      } else {
        preview = `
          <span class="ce-file-badge ce-file-badge-doc" title="Document" aria-hidden="true">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>
              <polyline points="14 2 14 8 20 8"/>
              <line x1="16" y1="13" x2="8" y2="13"/>
              <line x1="16" y1="17" x2="8" y2="17"/>
            </svg>
            ${escapeHTML(file.type || "DOC")}
          </span>`;
      }

      const isUploading = Boolean(file.uploading);
      const isError = Boolean(file.error);
      const progress = typeof file.progress === "number" ? file.progress : 100;

      return `
        <div class="ce-file-item ${isError ? 'is-error' : ''}" role="listitem" data-file-id="${escapeHTML(file.id)}">
          <div class="ce-file-preview">
            ${preview}
          </div>
          <div class="ce-file-details">
            <div class="ce-file-name-row">
              <span class="ce-file-name" title="${escapeHTML(file.name)}">${escapeHTML(file.name)}</span>
              <span class="ce-file-size">${formatFileSize(file.size)}</span>
            </div>
            ${isUploading ? `
              <div class="ce-file-progress-track" aria-label="Uploading file">
                <div class="ce-file-progress-bar" style="width: ${progress}%;"></div>
              </div>
            ` : ''}
            ${isError ? `
              <div class="ce-file-error-row">
                <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                  <path d="M8 15A7 7 0 1 1 8 1a7 7 0 0 1 0 14zm0-1A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM7.25 4v5h1.5V4h-1.5zm.75 8a1 1 0 1 0 0-2 1 1 0 0 0 0 2z"/>
                </svg>
                <span class="ce-file-error-text">${escapeHTML(file.error)}</span>
                <button type="button" class="ce-file-retry-btn" data-retry-id="${escapeHTML(file.id)}" aria-label="Retry upload of ${escapeHTML(file.name)}">Retry</button>
              </div>
            ` : ''}
          </div>
          <button type="button"
                  class="ce-file-remove"
                  data-remove-id="${escapeHTML(file.id)}"
                  aria-label="Remove ${escapeHTML(file.name)}"
                  title="Remove ${escapeHTML(file.name)}">
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true">
              <line x1="3" y1="3" x2="13" y2="13"/>
              <line x1="13" y1="3" x2="3" y2="13"/>
            </svg>
          </button>
        </div>
      `;
    }

    function removeFile(fileId) {
      const files = getFiles();
      const idx = files.findIndex((f) => f.id === fileId);
      if (idx !== -1) {
        if (files[idx].thumbnail && files[idx].thumbnail.startsWith("blob:")) {
          try { URL.revokeObjectURL(files[idx].thumbnail); } catch (e) {}
        }
        files.splice(idx, 1);
        state.dirty = true;
        clearInlineError();
        render();
        updateAllReadinessChecks();
      }
    }

    function retryFile(fileId) {
      const files = getFiles();
      const file = files.find((f) => f.id === fileId);
      if (file) {
        file.error = null;
        file.uploading = true;
        file.progress = 25;
        render();
        simulateUpload(file);
      }
    }

    function simulateUpload(docItem) {
      setTimeout(() => {
        docItem.progress = 75;
        const bar = zone.querySelector(`[data-file-id="${docItem.id}"] .ce-file-progress-bar`);
        if (bar) bar.style.width = "75%";
      }, 140);

      setTimeout(() => {
        docItem.progress = 100;
        docItem.uploading = false;
        const track = zone.querySelector(`[data-file-id="${docItem.id}"] .ce-file-progress-track`);
        if (track) {
          track.style.opacity = "0";
          setTimeout(() => track.remove(), 200);
        }
      }, 380);
    }

    function handleFiles(selectedFiles) {
      clearInlineError();
      const files = getFiles();
      const errMsgs = [];
      const validToAdd = [];

      Array.from(selectedFiles).forEach((file) => {
        const ext = "." + (file.name.split(".").pop() || "").toLowerCase();

        // 1. Check type
        if (!allowedExtensions.includes(ext)) {
          errMsgs.push(`"${file.name}" rejected: Only PDF, DOC, DOCX, JPG, PNG allowed.`);
          return;
        }

        // 2. Check size
        if (file.size > maxSizeBytes) {
          errMsgs.push(`"${file.name}" rejected: Exceeds 10MB limit (${formatFileSize(file.size)}).`);
          return;
        }

        // 3. Check duplicate
        const isDuplicate = files.some((f) => f.name === file.name && f.size === file.size) ||
          validToAdd.some((f) => f.name === file.name && f.size === file.size);
        if (isDuplicate) {
          errMsgs.push(`"${file.name}" is already added.`);
          return;
        }

        // 4. Check max limit
        if (files.length + validToAdd.length >= maxFiles) {
          errMsgs.push(`Maximum of ${maxFiles} files reached. "${file.name}" was not added.`);
          return;
        }

        let thumb = "";
        if (file instanceof File && (file.type.startsWith("image/") || /\.(jpe?g|png)$/i.test(file.name))) {
          try {
            thumb = URL.createObjectURL(file);
          } catch (e) {
            thumb = "";
          }
        }

        validToAdd.push({
          id: "doc-" + Date.now() + "-" + Math.random().toString(36).slice(2, 7),
          name: file.name,
          size: file.size,
          type: ext.replace(".", "").toUpperCase(),
          mime: file.type || "",
          thumbnail: thumb,
          uploading: true,
          progress: 30,
          fileRef: file,
        });
      });

      // Add valid files without discarding them
      if (validToAdd.length > 0) {
        validToAdd.forEach((item) => {
          files.push(item);
          simulateUpload(item);
        });
        state.dirty = true;
      }

      if (errMsgs.length > 0) {
        setInlineError(errMsgs.join(" "));
      } else {
        clearInlineError();
      }

      render();
      updateAllReadinessChecks();
    }

    // Drag and Drop listeners on zone
    ["dragenter", "dragover"].forEach((evt) => {
      zone.addEventListener(evt, (e) => {
        e.preventDefault();
        e.stopPropagation();
        zone.classList.add("is-dragover");
      });
    });

    ["dragleave", "drop"].forEach((evt) => {
      zone.addEventListener(evt, (e) => {
        e.preventDefault();
        e.stopPropagation();
        zone.classList.remove("is-dragover");
      });
    });

    zone.addEventListener("drop", (e) => {
      const dtFiles = e.dataTransfer?.files;
      if (dtFiles && dtFiles.length) {
        handleFiles(dtFiles);
      }
    });

    // Native file input listener
    input.addEventListener("change", () => {
      if (input.files && input.files.length) {
        handleFiles(input.files);
        input.value = "";
      }
    });

    // Click support on empty dropzone
    zone.addEventListener("click", () => {
      if (getFiles().length === 0) {
        input.click();
      }
    });

    // Keyboard support on empty dropzone
    zone.addEventListener("keydown", (e) => {
      if (getFiles().length === 0 && (e.key === "Enter" || e.key === " ")) {
        e.preventDefault();
        input.click();
      }
    });

    // Initial render
    render();

    const instance = { render, clearInlineError, setInlineError };
    dropzoneInstances.set(stateKey, instance);
    return instance;
  }

  function renderFileList(stateKey) {
    const inst = dropzoneInstances.get(stateKey);
    if (inst) {
      inst.render();
    }
  }

  function formatFileSize(bytes) {
    if (!bytes || bytes <= 0) return "0 B";
    if (bytes < 1024) return bytes + " B";
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
    return (bytes / (1024 * 1024)).toFixed(1) + " MB";
  }

  // 26. Live Event Preview Synchronizer
  function updateLivePreview() {
    const form = document.getElementById("createEventMainForm");
    if (!form) return;

    // Title
    const titleEl = document.getElementById("previewTitle");
    if (titleEl) {
      const titleText = form.eventName?.value.trim() || "Untitled Event";
      titleEl.textContent = titleText;
      titleEl.title = titleText;
    }

    // Event Source reflects directly under event name
    const srcEl = document.getElementById("previewSource");
    if (srcEl) {
      const srcVal = form.eventSource?.value;
      srcEl.textContent = srcVal ? `Source: ${srcVal}` : "Source: Not specified";
    }

    // Categories
    const tagsEl = document.getElementById("previewTags");
    if (tagsEl) {
      if (state.selectedCategories.length === 0) {
        tagsEl.innerHTML = '<span class="ce-preview-tag">General</span>';
      } else {
        tagsEl.innerHTML = sortCategories(state.selectedCategories).map((c) => `
          <span class="ce-preview-tag">${escapeHTML(c)}</span>
        `).join("");
      }
    }

    // Date & Time
    const dtEl = document.getElementById("previewDateTime");
    if (dtEl) {
      const d = form.eventDate?.value;
      const dEnd = form.eventDateEnd?.value;
      const isDiff = form.dailySchedule?.value === "Different time by day";
      const dateText = (d && dEnd && d !== dEnd)
        ? `${formatDatePreview(d)} - ${formatDatePreview(dEnd)}`
        : (d ? formatDatePreview(d) : "");

      if (isDiff) {
        if (dateText) {
          dtEl.textContent = `${dateText} · Schedule differs by day`;
          dtEl.classList.remove("is-muted");
        } else {
          dtEl.textContent = "Date and time not set";
          dtEl.classList.add("is-muted");
        }
      } else {
        const ts = form.timeStart?.value;
        const te = form.timeEnd?.value;
        if (dateText && ts && te) {
          dtEl.textContent = `${dateText} · ${ts} - ${te}`;
          dtEl.classList.remove("is-muted");
        } else if (dateText) {
          dtEl.textContent = dateText;
          dtEl.classList.remove("is-muted");
        } else {
          dtEl.textContent = "Date and time not set";
          dtEl.classList.add("is-muted");
        }
      }
    }

    // Venue
    const venueEl = document.getElementById("previewVenue");
    if (venueEl) {
      const v = form.venue?.value;
      const vLower = (v || "").toLowerCase();
      if (vLower.includes("outside pup") && form.customVenueName?.value.trim()) {
        venueEl.textContent = `${v} (${form.customVenueName.value.trim()})`;
      } else if (vLower.includes("inside pup") && (form.customVenueName?.value.trim() || getInsideRoomNumbers().length)) {
        const bldg = form.customVenueName?.value.trim() || "";
        const room = getInsideRoomNumbers().join(", ");
        const extra = [bldg, room].filter(Boolean).join(", ");
        venueEl.textContent = extra ? `${v} (${extra})` : v;
      } else if (vLower.includes("online") && form.onlineMeetingLink?.value.trim()) {
        venueEl.textContent = `${v} (${form.onlineMeetingLink.value.trim()})`;
      } else {
        venueEl.textContent = v || "Venue not set";
      }
      venueEl.classList.toggle("is-muted", !v);
    }

    const facultyInChargeEl = document.getElementById("previewFacultyInCharge");
    if (facultyInChargeEl) {
      facultyInChargeEl.textContent = state.facultyInCharge?.name
        ? `Faculty in charge: ${state.facultyInCharge.name}`
        : "Faculty in charge not set";
      facultyInChargeEl.classList.toggle("is-muted", !state.facultyInCharge?.name);
    }

    // Capacity
    const capEl = document.getElementById("previewCapacity");
    if (capEl) {
      const c = form.maxCapacity?.value;
      capEl.textContent = c ? `Capacity: ${c} attendees` : "Capacity not specified";
      capEl.classList.toggle("is-muted", !c);
    }

    // Registration Schedule (Start & End)
    const dlineEl = document.getElementById("previewDeadline");
    if (dlineEl) {
      const regStartVal = form.registrationStart?.value;
      const regEndVal = form.registrationEnd?.value || form.registrationDeadline?.value;
      if (regEndVal) {
        try {
          const eObj = new Date(regEndVal);
          const endFormatted = `${eObj.toLocaleDateString("en-US", { month: "short", day: "numeric" })} ${eObj.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}`;
          if (regStartVal) {
            const sObj = new Date(regStartVal);
            const startFormatted = `${sObj.toLocaleDateString("en-US", { month: "short", day: "numeric" })}`;
            dlineEl.textContent = `Reg: ${startFormatted} – ${endFormatted}`;
          } else {
            dlineEl.textContent = `Reg Ends: ${endFormatted}`;
          }
        } catch {
          dlineEl.textContent = `Reg Ends: ${regEndVal}`;
        }
        dlineEl.classList.remove("is-muted");
      } else {
        dlineEl.textContent = "Registration not set";
        dlineEl.classList.add("is-muted");
      }
    }

    // Target Year
    const yearEl = document.getElementById("previewTargetYear");
    if (yearEl) {
      yearEl.textContent = `Target: ${form.targetYear?.value || "All Levels"}`;
    }

    // Organizer
    const orgEl = document.getElementById("previewOrganizer");
    if (orgEl) {
      orgEl.textContent = readOnlyOrganizerValue;
    }
  }

  function formatDatePreview(isoStr) {
    try {
      const parts = isoStr.split("-");
      if (parts.length === 3) {
        const date = new Date(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10));
        return date.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
      }
    } catch {
      // fallback
    }
    return isoStr;
  }

  // 27. 8 Readiness Checks (Live Icons & Status)
  function parseTimeInMinutes(timeStr) {
    const match = /^(\d{1,2}):(\d{2})\s*(AM|PM)?$/i.exec((timeStr || "").trim());
    if (!match) return null;
    let hour = parseInt(match[1], 10);
    const min = parseInt(match[2], 10);
    const period = (match[3] || "AM").toUpperCase();
    if (hour < 1 || hour > 12 || min < 0 || min > 59) return null;
    if (period === "PM" && hour < 12) hour += 12;
    if (period === "AM" && hour === 12) hour = 0;
    return hour * 60 + min;
  }

  function checkCrossEventConflict(date, venue, startTimeStr, endTimeStr) {
    if (!date || !venue || !startTimeStr || !endTimeStr) return null;
    if (venue.startsWith("Others |") || venue.includes("Online")) return null;

    const startMins = parseTimeInMinutes(startTimeStr);
    const endMins = parseTimeInMinutes(endTimeStr);
    if (startMins === null || endMins === null) return null;

    const allEvents = [
      ...readJSON("recovibeOrganizerEvents", []),
      ...readJSON("recovibeTeacherEvents", []),
    ];

    const conflicting = allEvents.find((ev) => {
      if (!ev) return false;
      const evId = String(ev.id || ev.eventId || "");
      const currentEventId =
        state.editingEventId || state.submissionEventId || urlParams.get("resubmit") || "";
      if (currentEventId && evId === String(currentEventId)) return false;

      const eventStatuses = [ev.approvalStatus, ev.status]
        .map((value) => String(value || "").trim().toLowerCase().replace(/[\s_-]+/g, " "))
        .filter(Boolean)
        .map((status) =>
          ["pending approval", "pendingapproval", "approval pending"].includes(status)
            ? "pending"
            : status,
        );
      if (
        eventStatuses.some((status) => ["rejected", "cancelled", "canceled", "draft"].includes(status)) ||
        !eventStatuses.some((status) => ["pending", "approved", "ongoing"].includes(status))
      ) {
        return false;
      }

      const evDate = String(ev.date || ev.dateISO || ev.eventDate || "").slice(0, 10);
      if (evDate !== date) return false;

      const evVenue = String(ev.venue || ev.location || "");
      if (evVenue !== venue) return false;

      const timeRange = String(ev.time || "").split(/\s*[-–]\s*/);
      const evStart = parseTimeInMinutes(ev.startTime ? formatTo12Hr(ev.startTime) : timeRange[0]);
      const evEnd = parseTimeInMinutes(ev.endTime ? formatTo12Hr(ev.endTime) : timeRange[1]);

      if (evStart === null || evEnd === null) return false;

      return startMins < evEnd && endMins > evStart;
    });

    return conflicting || null;
  }

  function formatTo12Hr(t24) {
    if (!t24) return "";
    const p = t24.split(":");
    if (p.length < 2) return t24;
    const h = parseInt(p[0], 10);
    const m = p[1];
    return `${String(h % 12 || 12).padStart(2, "0")}:${m} ${h < 12 ? "AM" : "PM"}`;
  }

  function updateAllReadinessChecks() {
    const readinessTotal = isOrganizerPage ? 9 : 8;
    const form = document.getElementById("createEventMainForm");
    if (!form) return { readyCount: 0, total: readinessTotal, isReady: false, remainingCount: readinessTotal, failingChecks: [] };

    let readyCount = 0;
    const failingChecks = [];
    const manilaInfo = getManilaDateInfo();

    // 1. Event name provided (5-150 chars)
    const nameVal = form.eventName?.value.trim() || "";
    const namePass = nameVal.length >= 5 && nameVal.length <= 150 &&
      /^[\p{L}\p{N}\p{P}\p{Zs}]+$/u.test(nameVal);
    setCheckStatus("check-name", namePass, "Event name provided (5-150 chars)");
    if (namePass) {
      readyCount++;
    } else {
      failingChecks.push({
        id: "eventName",
        label: "Event name provided (5-150 chars)",
        message: nameVal.length === 0 ? "Event name is required (minimum 5 characters)." : "Event name must contain 5 to 150 valid characters.",
      });
    }

    // 2. At least 1 category selected (1 to 3)
    const catPass = state.selectedCategories.length >= 1 && state.selectedCategories.length <= 3;
    setCheckStatus("check-category", catPass, "1 to 3 categories selected");
    if (catPass) {
      readyCount++;
    } else {
      failingChecks.push({
        id: "category",
        label: "1 to 3 categories selected",
        message: state.selectedCategories.length === 0 ? "Please select 1 to 3 categories for this event." : "You can select at most 3 categories.",
      });
    }

    // 3. Time End is after Time Start & within 4 AM - 9 PM (or per-day schedule valid)
    const isDifferentDaily = form.dailySchedule?.value === "Different time by day";
    const dateVal = form.eventDate?.value || "";
    const currentMins = getManilaCurrentMinutes();
    let timesPass = false;
    let timesErrMsg = "Time End must be after Time Start (4 AM - 9 PM)";

    if (isDifferentDaily) {
      const rows = document.querySelectorAll("#dailyScheduleList .ce-daily-schedule-row");
      if (rows.length > 0) {
        let allRowsValid = true;
        let dailyError = "";
        const includedRows = [...rows].filter((row) =>
          row.querySelector(".ce-daily-participation")?.checked,
        );
        if (includedRows.length === 0) {
          allRowsValid = false;
          dailyError = "At least one event date must remain included.";
        }
        rows.forEach((row) => {
          if (!row.querySelector(".ce-daily-participation")?.checked) return;
          const rowDate = row.dataset.date;
          const sInp = row.querySelector(".ce-daily-start-input")?.value;
          const eInp = row.querySelector(".ce-daily-end-input")?.value;
          const sMins = parseTimeInMinutes(sInp);
          const eMins = parseTimeInMinutes(eInp);
          const passedRow = rowDate === manilaInfo.todayStr ? (sMins !== null && sMins > currentMins) : true;
          const limitsPass = sMins !== null && eMins !== null && sMins >= 240 && sMins <= 1260 && eMins >= 240 && eMins <= 1260;
          if (!limitsPass || eMins <= sMins || !passedRow) {
            allRowsValid = false;
            if (!dailyError) {
              if (sMins === null || eMins === null) dailyError = "Start and End times are required for all dates.";
              else if (sMins < 240 || sMins > 1260 || eMins < 240 || eMins > 1260) dailyError = "Time must be between 4:00 AM and 9:00 PM.";
              else if (eMins <= sMins) dailyError = "Daily end time must be after start time.";
              else if (!passedRow) dailyError = "Start time for today has already passed.";
            }
          }
        });
        timesPass = allRowsValid;
        if (!timesPass) timesErrMsg = dailyError || "Please configure valid daily schedule dates and times.";
      } else {
        timesErrMsg = "Please configure valid daily schedule dates and times.";
      }
    } else {
      const tStart = parseTimeInMinutes(form.timeStart?.value);
      const tEnd = parseTimeInMinutes(form.timeEnd?.value);
      const passedCheck = dateVal === manilaInfo.todayStr ? (tStart !== null && tStart > currentMins) : true;
      const timeLimitsPass = tStart !== null && tEnd !== null && tStart >= 240 && tStart <= 1260 && tEnd >= 240 && tEnd <= 1260;
      timesPass = timeLimitsPass && tEnd > tStart && passedCheck;
      if (!timesPass) {
        if (tStart === null || tEnd === null) timesErrMsg = "Time Start and Time End are required.";
        else if (tStart < 240 || tStart > 1260 || tEnd < 240 || tEnd > 1260) timesErrMsg = "Time must be between 4:00 AM and 9:00 PM.";
        else if (tEnd <= tStart) timesErrMsg = "Time End must be strictly after Time Start.";
        else if (!passedCheck) timesErrMsg = "Start time for today has already passed.";
      }

      [
        ["timeStart", tStart === null ? "Time start is required." : tStart < 240 || tStart > 1260 ? "Time must be between 4:00 AM and 9:00 PM." : !passedCheck ? "Start time for today has already passed." : ""],
        ["timeEnd", tEnd === null ? "Time end is required." : tEnd < 240 || tEnd > 1260 ? "Time must be between 4:00 AM and 9:00 PM." : tStart !== null && tEnd <= tStart ? "Time End must be strictly after Time Start." : ""],
      ].forEach(([id, message]) => {
        const error = document.getElementById(`error-${id}`);
        const wrap = document.getElementById(`wrap-${id}`);
        const input = document.getElementById(id);
        if (message) {
          if (error) {
            error.textContent = message;
            error.hidden = false;
          }
          wrap?.classList.add("has-error");
          input?.setAttribute("aria-invalid", "true");
          input?.classList.add("has-error");
        } else {
          clearFieldError(id);
        }
      });
    }

    if (isDifferentDaily) {
      const dailyError = timesPass ? "" : timesErrMsg;
      const error = document.getElementById("error-dailySchedule");
      const wrap = document.getElementById("wrap-dailySchedule");
      if (dailyError) {
        if (error) {
          error.textContent = dailyError;
          error.hidden = false;
        }
        wrap?.classList.add("has-error");
      } else {
        clearFieldError("dailySchedule");
      }
    } else {
      clearFieldError("dailySchedule");
    }

    setCheckStatus(
      "check-times",
      timesPass,
      "Time End must be after Time Start (4 AM - 9 PM)"
    );
    if (timesPass) {
      readyCount++;
    } else {
      failingChecks.push({
        id: isDifferentDaily ? "dailySchedule" : "timeEnd",
        label: "Time End is after Time Start",
        message: timesErrMsg,
      });
    }

    // 4. Cross-event venue conflict check
    const selectedVenueNames = getSelectedVenues();
    const venueVal = selectedVenueNames[0] || form.venue?.value || "";
    let conflict = null;
    if (isDifferentDaily) {
      const rows = document.querySelectorAll("#dailyScheduleList .ce-daily-schedule-row");
      for (const row of rows) {
        if (!row.querySelector(".ce-daily-participation")?.checked) continue;
        const rowDate = row.dataset.date;
        const sInp = row.querySelector(".ce-daily-start-input")?.value;
        const eInp = row.querySelector(".ce-daily-end-input")?.value;
        for (const selectedVenue of (selectedVenueNames.length ? selectedVenueNames : [venueVal])) {
          conflict = checkCrossEventConflict(rowDate, selectedVenue, sInp, eInp);
          if (conflict) {
            conflict.venue = selectedVenue;
            break;
          }
        }
        if (conflict) {
          conflict.date = rowDate;
          conflict.startTime = sInp;
          conflict.endTime = eInp;
          break;
        }
      }
    } else {
      for (const selectedVenue of (selectedVenueNames.length ? selectedVenueNames : [venueVal])) {
        conflict = checkCrossEventConflict(dateVal, selectedVenue, form.timeStart?.value, form.timeEnd?.value);
        if (conflict) {
          conflict.venue = selectedVenue;
          break;
        }
      }
    }
    state.conflict = conflict;
    document.querySelectorAll(".ce-daily-schedule-row").forEach((row) => {
      const conflictEl = row.querySelector(".ce-daily-conflict");
      if (!conflictEl) return;
      const isRowConflict = isDifferentDaily && conflict && conflict.date === row.dataset.date;
      conflictEl.hidden = !isRowConflict;
      row.classList.toggle("has-conflict", Boolean(isRowConflict));
      if (isRowConflict) {
        conflictEl.textContent = `${conflict.venue || venueVal} is already booked from ${conflict.startTime || ""} to ${conflict.endTime || ""}${conflict.title ? ` for "${conflict.title}"` : ""}.`;
      } else {
        conflictEl.textContent = "";
      }
    });
    const conflictPass = !conflict;
    setCheckStatus("check-conflict", conflictPass, conflict ? `Venue conflict with "${conflict.title || "another event"}"` : "No venue booking conflict");
    if (conflictPass) {
      readyCount++;
    } else {
      failingChecks.push({
        id: "venue",
        label: "No venue booking conflict",
        message: `Venue conflict with "${conflict?.title || "another event"}" at the selected schedule.`,
      });
    }

    // 5. Registration Start & End (end must be at or before event start & start < end)
    let deadlinePass = false;
    let deadlineLabel = "Registration end must be at or before event start time";
    let deadlineErrMsg = "Registration end must be at or before event start time";
    const regStartVal = form.registrationStart?.value;
    const regEndVal = form.registrationEnd?.value || form.registrationDeadline?.value;

    if (regEndVal && dateVal) {
      const dlineDate = new Date(regEndVal);
      const isPast = dlineDate < new Date();
      const maxEndStr = calculateMaxRegistrationEnd(dateVal);
      const eventStartDate = maxEndStr ? new Date(maxEndStr) : null;
      const isAfterEventStart = Boolean(
        eventStartDate &&
          !Number.isNaN(eventStartDate.getTime()) &&
          dlineDate > eventStartDate,
      );
      const startBeforeEnd = !regStartVal || (new Date(regStartVal) < dlineDate);

      if (!isPast && !isAfterEventStart && startBeforeEnd && !isNaN(dlineDate.getTime())) {
        deadlinePass = true;
        deadlineLabel = "Registration end is at or before event start time";
      } else if (isAfterEventStart) {
        deadlineLabel = "Registration end cannot be after event start time";
        deadlineErrMsg = "Registration end cannot be after event start time.";
      } else if (!startBeforeEnd) {
        deadlineLabel = "Registration start must be earlier than Registration end";
        deadlineErrMsg = "Registration start must be earlier than Registration end.";
      } else if (isPast) {
        deadlineLabel = "Registration end cannot be in the past";
        deadlineErrMsg = "Registration end cannot be in the past.";
      }
    } else {
      deadlineErrMsg = !dateVal ? "Please select Date Start first." : "Registration start and end dates are required.";
    }
    setCheckStatus("check-deadline", deadlinePass, deadlineLabel);
    if (deadlinePass) {
      readyCount++;
    } else {
      failingChecks.push({
        id: "registrationEnd",
        label: "Registration end is at or before event start time",
        message: deadlineErrMsg,
      });
    }

    // 6. Capacity is within venue limit
    let capacityPass = true;
    let capErrMsg = "Capacity must be at least 1.";
    const capValue = form.maxCapacity?.value.trim() || "";
    const capVal = capValue ? Number(capValue) : NaN;
    const venueRecord = VENUES_FLAT_MAP[venueVal];
    const selectedVenueRecords = selectedVenueNames
      .map((name) => VENUES_FLAT_MAP[name])
      .filter(Boolean);
    const maxVenueLimit = selectedVenueCapacityLimit(
      selectedVenueNames,
      selectedVenueRecords,
      venueRecord?.maxCapacity,
    );
    const isOutsideVenueSelected = selectedVenueNames.includes("Others | Outside PUP");
    capErrMsg = getCapacityValidationError(capValue, maxVenueLimit, selectedVenueNames);
    capacityPass = isOutsideVenueSelected || !capErrMsg;
    setCheckStatus(
      "check-capacity",
      capacityPass,
      isOutsideVenueSelected
        ? "Capacity not required for off-campus venue"
        : capacityPass
          ? "Capacity is within venue limit"
          : capErrMsg,
    );
    if (capacityPass) {
      readyCount++;
    } else {
      failingChecks.push({
        id: "maxCapacity",
        label: "Capacity is within venue limit",
        message: capErrMsg,
      });
    }

    // 7. Contact person name and valid email (no numbers in name)
    const contactNameVal = form.contactName?.value.trim() || "";
    const contactEmailVal = form.contactEmail?.value.trim() || "";
    const noNumsInName = !/\d/.test(contactNameVal);
    const emailValid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contactEmailVal);
    const contactPass = contactNameVal.length >= 2 && noNumsInName && emailValid;
    let contactErrMsg = "Provide contact person name and valid email";
    if (!contactPass) {
      if (contactNameVal.length < 2) contactErrMsg = "Contact person name is required (min 2 characters).";
      else if (!noNumsInName) contactErrMsg = "Contact person name cannot contain numbers.";
      else if (!emailValid) contactErrMsg = "A valid email address is required for the contact person.";
    }
    setCheckStatus("check-contact", contactPass, contactPass ? "Contact person name and email provided" : "Provide contact person name and valid email");
    if (contactPass) {
      readyCount++;
    } else {
      failingChecks.push({
        id: contactNameVal.length < 2 || !noNumsInName ? "contactName" : "contactEmail",
        label: "Contact person name and valid email",
        message: contactErrMsg,
      });
    }

    // 8. Required admin review documents
    const approvalPass = proposalDocumentUploader?.hasAllDocuments() ||
      ["concept-paper", "program-flow", "permission-to-conduct"].every((slot) =>
        state.adminDocuments.some((document) => document.slot === slot),
      );
    const checkMsg = approvalPass
      ? "All three admin review documents are attached"
      : "Upload the Concept Paper, Program Flow, and Permission to Conduct Activity";
    setCheckStatus("check-approvalDocs", approvalPass, checkMsg);
    if (approvalPass) {
      readyCount++;
    } else {
      failingChecks.push({
        id: "adminDocsList",
        label: "Admin review documents",
        message: "Upload all three required admin review documents.",
      });
    }

    if (isOrganizerPage) {
      const facultyInChargePass = isFacultyInChargeSelected();
      setCheckStatus("check-facultyInCharge", facultyInChargePass, "Faculty in charge selected");
      if (facultyInChargePass) {
        readyCount++;
      } else {
        failingChecks.push({
          id: "facultyInCharge",
          label: "Faculty in charge selected",
          message: "Select a faculty in charge.",
        });
      }
    }

    // Summary Badge & Progress Bar in Side Panel & Bottom Bar
    const badge = document.getElementById("checksBadge");
    if (badge) {
      badge.textContent = `${readyCount} of ${readinessTotal} Ready`;
      badge.classList.toggle("is-complete", readyCount === readinessTotal);
    }

    const bar = document.getElementById("checksProgressBar");
    if (bar) {
      const pct = Math.round((readyCount / readinessTotal) * 100);
      bar.style.width = `${pct}%`;
      bar.classList.toggle("is-complete", readyCount === readinessTotal);
    }

    const bText = document.getElementById("bottomStatusText");
    if (bText) {
      if (readyCount === readinessTotal) {
        bText.textContent = `All ${readinessTotal} readiness checks passed. Ready for submission!`;
        bText.style.color = "#15803d";
      } else {
        bText.textContent = `${readinessTotal - readyCount} check${readinessTotal - readyCount === 1 ? "" : "s"} remaining before submitting.`;
        bText.style.color = "#b91c1c";
      }
    }

    return {
      readyCount,
      total: readinessTotal,
      isReady: readyCount === readinessTotal,
      remainingCount: readinessTotal - readyCount,
      failingChecks,
    };
  }

  function setCheckStatus(elementId, passed, labelText) {
    const el = document.getElementById(elementId);
    if (!el) return;
    el.classList.toggle("is-passed", passed);
    el.classList.toggle("is-failed", !passed);
    const icon = el.querySelector(".ce-check-icon");
    if (icon) {
      icon.textContent = passed ? "✓" : "✕";
    }
    const sr = el.querySelector(".ce-check-status-sr");
    if (sr) {
      sr.textContent = passed ? "Passed: " : "Not yet: ";
    }
    const label = el.querySelector(".ce-check-label");
    if (label && labelText) {
      label.textContent = labelText;
    }
  }

  // 28. Comprehensive Form Validation on Submit
  function validateForm(step = null) {
    const form = document.getElementById("createEventMainForm");
    if (!form) return false;

    let isValid = true;
    let firstErrorElement = null;
    let insideVenueInvalidControl = null;
    const shouldValidateStep = (stepNumber) => step === null || step === stepNumber;

    function markError(id, msg) {
      isValid = false;
      const errEl = document.getElementById(`error-${id}`);
      const wrapEl = document.getElementById(`wrap-${id}`);
      let inputEl = document.getElementById(id);
      if (!inputEl) {
        if (id === "approvalDocs") inputEl = document.getElementById("dropzoneApproval");
        else if (id === "participantDocs") inputEl = document.getElementById("participantDocsUploader");
        else if (id === "targetDepartments") inputEl = document.querySelector(".ce-target-organization");
        else if (id === "highlyEncouragedYearLevels") inputEl = document.getElementById("attendanceHighlyEncouraged");
        else if (id === "facultyChips") inputEl = document.getElementById("facultySearchInput");
        else if (id === "facultyInCharge") inputEl = document.getElementById("facultyInChargeSearchInput");
      }
      if (errEl) {
        errEl.textContent = msg;
        errEl.hidden = false;
      }
      if (wrapEl) wrapEl.classList.add("has-error");
      if (inputEl) {
        inputEl.setAttribute("aria-invalid", "true");
        inputEl.classList.add("has-error");
      }
      if (!firstErrorElement && inputEl) {
        firstErrorElement = inputEl;
      }
    }

    // Clear old errors
    root.querySelectorAll(".ce-error").forEach((el) => {
      if (el.id === "insidePupVenueError") return;
      el.textContent = "";
      el.hidden = true;
    });
    root.querySelectorAll(".has-error").forEach((el) => el.classList.remove("has-error"));
    if (shouldValidateStep(2) &&
        getSelectedVenues().includes("Others | Inside PUP")) {
      const insideVenueError = form.querySelector("#insidePupVenueError");
      if (insideVenueError && !insideVenueError.hidden) {
        isValid = false;
        insideVenueInvalidControl = form.querySelector(
          '#insidePupCampus[aria-invalid="true"], #insidePupBuilding[aria-invalid="true"], #insidePupRoomInput[aria-invalid="true"]',
        );
        if (!firstErrorElement && insideVenueInvalidControl) {
          firstErrorElement = insideVenueInvalidControl;
        }
      }
    }
    root.querySelectorAll("[aria-invalid]").forEach((el) => el.removeAttribute("aria-invalid"));
    if (insideVenueInvalidControl) {
      insideVenueInvalidControl.setAttribute("aria-invalid", "true");
      insideVenueInvalidControl.classList.add("has-error");
    }
    root.querySelectorAll(".ce-hint.ce-error-hint").forEach((hint) => {
      if (hint.dataset.normalHelper) hint.textContent = hint.dataset.normalHelper;
      hint.classList.remove("ce-error-hint");
    });

    const manilaInfo = getManilaDateInfo();

    // 1. Event Name
    const nameVal = form.eventName?.value.trim() || "";
    if (shouldValidateStep(1) && (nameVal.length < 5 || nameVal.length > 150)) {
      markError("eventName", "Event name must contain 5 to 150 characters.");
    } else if (shouldValidateStep(1) && !/^[\p{L}\p{N}\p{P}\p{Zs}]+$/u.test(nameVal)) {
      markError("eventName", "Use letters, numbers, spaces, and punctuation only; line breaks and emoji are not allowed.");
    }

    // 2. Categories
    if (shouldValidateStep(1) && (state.selectedCategories.length < 1 || state.selectedCategories.length > 3)) {
      markError("category", "Please select 1 to 3 categories for this event.");
    }

    // 3. Date Validation (Asia/Manila today through the same date two years ahead)
    const dateVal = form.eventDate?.value || "";
    if (shouldValidateStep(2) && !dateVal) {
      markError("eventDate", "Date Start is required.");
    } else if (shouldValidateStep(2) && (dateVal < manilaInfo.todayStr || dateVal > manilaInfo.maxDateStr)) {
      markError("eventDate", `Choose a date from today through ${manilaInfo.maxDateStr}.`);
    }

    const dateEndVal = form.eventDateEnd?.value || "";
    if (shouldValidateStep(2) && !dateEndVal) {
      markError("eventDateEnd", "Date End is required.");
    } else if (shouldValidateStep(2) && dateEndVal < dateVal) {
      markError("eventDateEnd", "Date End cannot be earlier than Date Start.");
    } else if (shouldValidateStep(2) && dateEndVal > manilaInfo.maxDateStr) {
      markError("eventDateEnd", `Date End cannot be later than ${manilaInfo.maxDateStr}.`);
    }

    if (shouldValidateStep(2) && form.recurrenceFrequency?.value !== "none") {
      const interval = Number(form.recurrenceInterval?.value);
      const recurrenceEndDate = form.recurrenceEndDate?.value || "";
      const occurrenceCount = form.recurrenceOccurrenceCount?.value || "";
      if (!Number.isInteger(interval) || interval < 1 || interval > 365) {
        markError("recurrenceInterval", "Repeat interval must be a whole number from 1 to 365.");
      }
      if (
        recurrenceEndDate &&
        (recurrenceEndDate < dateVal || recurrenceEndDate > manilaInfo.maxDateStr)
      ) {
        markError("recurrenceEndDate", "Choose a recurrence end date on or after Date Start.");
      }
      if (
        occurrenceCount &&
        (!Number.isInteger(Number(occurrenceCount)) ||
          Number(occurrenceCount) < 1 ||
          Number(occurrenceCount) > 1000)
      ) {
        markError("recurrenceOccurrenceCount", "Occurrence count must be a whole number from 1 to 1000.");
      }
      if (!recurrenceEndDate && !occurrenceCount) {
        markError("recurrenceFrequency", "Set a repeat-until date or an occurrence limit.");
      }
    }

    // 4. Time Start & Time End / Daily Schedule
    const isDifferentDaily = form.dailySchedule?.value === "Different time by day";
    if (shouldValidateStep(2) && isDifferentDaily) {
      const rows = document.querySelectorAll("#dailyScheduleList .ce-daily-schedule-row");
      if (rows.length === 0) {
        markError("dailySchedule", "Please select valid start and end dates for daily schedule.");
      } else {
        let dailyError = null;
        const includedRows = [...rows].filter((row) =>
          row.querySelector(".ce-daily-participation")?.checked,
        );
        if (includedRows.length === 0) {
          markError("dailySchedule", "At least one event date must remain included.");
        }
        rows.forEach((row) => {
          if (!row.querySelector(".ce-daily-participation")?.checked) return;
          const rowDate = row.dataset.date;
          const sInp = row.querySelector(".ce-daily-start-input")?.value;
          const eInp = row.querySelector(".ce-daily-end-input")?.value;
          const sMins = parseTimeInMinutes(sInp);
          const eMins = parseTimeInMinutes(eInp);
          if (sMins === null || eMins === null) {
            dailyError = dailyError || "Start and End times are required for all dates.";
          } else if (sMins < 240 || sMins > 1260 || eMins < 240 || eMins > 1260) {
            dailyError = dailyError || "Time must be between 4:00 AM and 9:00 PM.";
          } else if (eMins <= sMins) {
            dailyError = dailyError || "Daily end time must be after start time.";
          } else if (rowDate === manilaInfo.todayStr && sMins <= getManilaCurrentMinutes()) {
            dailyError = dailyError || "Start time for today has already passed.";
          }
        });
        if (dailyError) {
          markError("dailySchedule", dailyError);
        }
      }
    } else if (shouldValidateStep(2)) {
      const tStart = parseTimeInMinutes(form.timeStart?.value);
      const tEnd = parseTimeInMinutes(form.timeEnd?.value);

      if (tStart === null) {
        markError("timeStart", "Time start is required.");
      } else if (tStart < 240 || tStart > 1260) {
        markError("timeStart", "Time must be between 4:00 AM and 9:00 PM.");
      } else if (dateVal === manilaInfo.todayStr && tStart <= getManilaCurrentMinutes()) {
        markError("timeStart", "Start time has already passed");
      }

      if (tEnd === null) {
        markError("timeEnd", "Time end is required.");
      } else if (tEnd < 240 || tEnd > 1260) {
        markError("timeEnd", "Time must be between 4:00 AM and 9:00 PM.");
      } else if (tStart !== null && tEnd <= tStart) {
        markError("timeEnd", "Time End must be strictly after Time Start.");
      }
    }

    // 5. Venue & Conditional Fields
    const venueVal = form.venue?.value || "";
    const venueRecord = VENUES_FLAT_MAP[venueVal];
    if (shouldValidateStep(2) && !venueVal) {
      markError("venue", "Please select a venue for the event.");
    } else if (shouldValidateStep(2)) {
      const vLower = venueVal.toLowerCase();
      const selectedVenueNames = getSelectedVenues();
      const isInsideOther = selectedVenueNames.some(
        (name) => name.trim().toLowerCase() === "others | inside pup",
      );
      const isOutside = selectedVenueNames.some(
        (name) => name.trim().toLowerCase() === "others | outside pup",
      );
      if (isOutside) {
        const outsideLocation = form.querySelector("#outsideVenueLocation")?.value.trim() || "";
        if (!outsideLocation) {
          markError("outsideVenueLocation", "Please enter the Outside Venue / Location.");
        }
      }
      if (isInsideOther) {
        const insideVenueError = form.querySelector("#insidePupVenueError");
        if (getInsideRoomNumbers().length === 0 &&
            (!insideVenueError || insideVenueError.hidden)) {
          markError("customVenueAddress", "Please enter the Room Number.");
        }
      } else if (!isOutside && (vLower.includes("online") || venueRecord?.type === "online")) {
        const link = form.onlineMeetingLink?.value.trim() || "";
        if (!link) {
          markError("onlineMeetingLink", "Please enter the Meeting Link for online events.");
        }
      }
    }

    // 6. Capacity
    const selectedVenueNames = getSelectedVenues();
    const selectedVenueRecords = selectedVenueNames
      .map((name) => VENUES_FLAT_MAP[name])
      .filter(Boolean);
    const maxVenueLimit = selectedVenueCapacityLimit(
      selectedVenueNames,
      selectedVenueRecords,
      venueRecord?.maxCapacity,
    );
    const capValue = form.maxCapacity?.value.trim() || "";
    const capacityValidationError = getCapacityValidationError(
      capValue,
      maxVenueLimit,
      selectedVenueNames,
    );
    if (shouldValidateStep(2) && capacityValidationError) {
      markError("maxCapacity", capacityValidationError);
    }

    // 7. Venue Conflict
    if (shouldValidateStep(2) && state.conflict) {
      markError("venue", `Conflict: Venue is already booked on this date/time for "${state.conflict.title || "another event"}".`);
    }

    // 8. Registration Start & Registration End
    if (shouldValidateStep(4)) {
      Object.entries(getRegistrationWindowErrors(true)).forEach(([id, message]) => {
        markError(id, message);
      });
    }

    // 9. Required event detail text and structured lists
    const descriptionVal = form.description?.value.trim() || "";
    if (shouldValidateStep(5) && (descriptionVal.length < 20 || descriptionVal.length > 1500)) {
      markError("description", "Event Description must contain 20 to 1,500 characters.");
    }
    const rationaleVal = form.rationale?.value.trim() || "";
    if (shouldValidateStep(5) && (rationaleVal.length < 20 || rationaleVal.length > 1500)) {
      markError("rationale", "Rationale must contain 20 to 1,500 characters.");
    }
    const getBulletEntries = (value) => String(value || "")
      .split(/\r?\n/)
      .map((entry) => entry.trim().replace(/^[•*–-]\s*/, "").trim())
      .filter(Boolean);
    const objectives = getBulletEntries(form.keyDetails?.value);
    if (shouldValidateStep(5) && (objectives.length < 1 || objectives.length > 10 || objectives.some((item) => item.length < 5 || item.length > 300))) {
      markError("keyDetails", "Enter 1 to 10 objectives, each 5 to 300 characters.");
    }
    const requirements = getBulletEntries(form.requirements?.value);
    if (shouldValidateStep(5) && (requirements.length > 20 || requirements.some((item) => item.length < 2 || item.length > 300))) {
      markError("requirements", "Enter no more than 20 reminders, each 2 to 300 characters.");
    }

    // 10. Contact Person Name
    const contactNameVal = form.contactName?.value.trim() || "";
    if (shouldValidateStep(5) && !/^[\p{L} .-]{2,100}$/u.test(contactNameVal)) {
      markError("contactName", "Enter a 2 to 100 character name using letters, spaces, periods, and hyphens only.");
    }

    // 11. Contact Person Email
    const contactEmailVal = form.contactEmail?.value.trim() || "";
    if (shouldValidateStep(5) && (!contactEmailVal || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contactEmailVal))) {
      markError("contactEmail", "A valid email address is required for the contact person.");
    }

    // 12. Optional Contact Phone
    const phoneVal = (form.contactPhone?.value || "").trim();
    if (shouldValidateStep(5) && phoneVal && phoneVal !== "09" && !/^09\d{9}$/.test(phoneVal)) {
      markError("contactPhone", "Contact number must be 11 digits starting with 09 (e.g. 09171234567).");
    }

    // 13. Required proposal documents
    if (shouldValidateStep(5) && !proposalDocumentUploader?.isValid()) {
      isValid = false;
      showToast("Upload the Concept Paper, Program Flow, and Permission to Conduct Activity.");
    }

    const registeredFaculty = step === null ? loadFacultyPool() : [];
    if (shouldValidateStep(5) && isOrganizerPage) {
      if (!state.facultyInCharge?.id || !state.facultyInCharge?.name) {
        markError("facultyInCharge", "Select a faculty in charge.");
      } else if (!isFacultyInChargeSelected()) {
        const duplicate = state.participatingFaculty.some((faculty) => isSameFaculty(faculty, state.facultyInCharge));
        markError(
          "facultyInCharge",
          duplicate
            ? "Faculty in charge cannot also be a participating faculty member."
            : "Select a faculty in charge from the registered faculty list.",
        );
      }
    }

    const unregisteredFaculty = step === null && state.participatingFaculty.some((selected) =>
      !registeredFaculty.some((faculty) =>
        (selected.id && faculty.id === selected.id) ||
        String(faculty.name || "").trim().toLowerCase() === String(selected.name || "").trim().toLowerCase(),
      ),
    );
    if (shouldValidateStep(5) && unregisteredFaculty) {
      markError("facultyChips", "Select participating faculty from registered faculty members only.");
    }

    // 13. Sequential Approval Steps
    const requiredStages = getFormApprovalStageOptions().filter(isFormApprovalStageRequired);
    const missingReq = requiredStages.filter((stage) =>
      !state.selectedApprovers.includes(stage.id) &&
      !state.selectedApprovers.includes(stage.name) &&
      !state.selectedApprovers.includes(stage.key),
    );
    const activeApprovalStages = getSelectedApprovalStages();
    const approvalStepsError = getApprovalStepsValidationError();
    if (shouldValidateStep(3) && (missingReq.length > 0 || !state.selectedApprovers || approvalStepsError ||
        activeApprovalStages.some((stage) => !stage.key))) {
      markError(
        "approvers",
        missingReq.length
          ? "All required approval steps must be included in the approval chain."
          : approvalStepsError || "Approval steps must use valid stage keys.",
      );
    }

    // 14. Target Audience
    const targetAudienceVal = normalizeTargetAudience(form.targetAudience?.value || state.targetAudience || "");
    if (shouldValidateStep(3) && !targetAudienceVal) {
      markError("targetAudience", "Please select a target audience.");
    } else if (shouldValidateStep(3) && targetAudienceVal !== "Open to All") {
      state.targetDepartments = getSelectedTargetDepartments();
      const selectedOrganizations = getSelectedTargetOrganizations();
      if (
        targetAudienceVal === "Organization Members Only" &&
        selectedOrganizations.length === 0
      ) {
        markError(
          "targetDepartments",
          "Your organization could not be verified as the target organization.",
        );
      } else if (
        targetAudienceVal === "Mixed Audience" &&
        selectedOrganizations.length === 0
      ) {
        markError("targetDepartments", "Select at least one target organization.");
      } else if (state.targetDepartments.length === 0 && selectedOrganizations.length === 0) {
        markError(
          "targetDepartments",
          "Select at least one target organization or department.",
        );
      }
      const sectionsInput = document.getElementById("targetSections");
      const sectionsMode = document.getElementById("targetSectionsMode")?.value || "all";
      if (sectionsMode === "others") {
        if (sectionsInput?.value.trim()) {
          addTargetSectionTags(sectionsInput.value);
          sectionsInput.value = "";
        }
        const sections = state.targetSections;
        if (sections.length === 0) {
          markError("targetSections", "Add at least one section or choose All Sections.");
        } else if (sections.some((section) => !/^\d{1,2}-\d{1,2}$/.test(section)) ||
            new Set(sections.map((section) => section.toLowerCase())).size !== sections.length) {
          markError("targetSections", "Use unique section values such as 1-1 or 2-3.");
        }
      } else {
        state.targetSections = [];
      }
    }

    const attendanceRequirement = normalizeAttendanceRequirement(
      form.attendanceRequirement?.value,
    );
    if (shouldValidateStep(3) && !attendanceRequirement) {
      markError("attendanceRequirement", "Select an attendance requirement.");
    } else if (shouldValidateStep(3)) {
      state.attendanceRequirement = attendanceRequirement;
    }
    if (shouldValidateStep(3)) syncHighlyEncouragedYearLevels();
    const attendanceHighlyEncouraged =
      Boolean(form.attendanceHighlyEncouraged?.checked);
    const highlyEncouragedYearLevels = attendanceHighlyEncouraged
      ? getSelectedHighlyEncouragedYearLevels()
      : [];
    if (shouldValidateStep(3) && attendanceHighlyEncouraged && highlyEncouragedYearLevels.length === 0) {
      markError(
        "highlyEncouragedYearLevels",
        "Select at least one eligible year level for Highly Encouraged attendance.",
      );
    }
    if (shouldValidateStep(3)) {
      state.attendanceHighlyEncouraged = attendanceHighlyEncouraged;
      state.attendanceTargetYearLevels = resolveAttendanceTargetYearLevels();
      state.highlyEncouragedYearLevels = highlyEncouragedYearLevels;
    }

    // 15. External Guests validation if any added
    if (shouldValidateStep(3)) collectExternalGuests();
    if (shouldValidateStep(3) && state.externalGuests && state.externalGuests.length > 0) {
      const guestCards = document.querySelectorAll("#externalGuestsList .ce-guest-card");
      const seenGuests = new Set();
      const guestErrors = [];
      state.externalGuests.forEach((guest, idx) => {
        const card = guestCards[idx];
        const fields = {
          name: card?.querySelector(".ce-guest-name"),
          organization: card?.querySelector(".ce-guest-org"),
          contact: card?.querySelector(".ce-guest-email"),
          role: card?.querySelector(".ce-guest-role"),
          needs: card?.querySelector(".ce-guest-access"),
        };
        const fail = (field, message) => {
          const input = fields[field];
          if (input) {
            input.classList.add("has-error");
            input.setAttribute("aria-invalid", "true");
            if (!firstErrorElement) firstErrorElement = input;
          }
          guestErrors.push(`Guest ${idx + 1}: ${message}`);
          isValid = false;
        };
        if (!/^[\p{L} .-]{2,100}$/u.test(guest.name)) {
          fail("name", "enter a 2 to 100 character name using letters, spaces, periods, or hyphens.");
        }
        if (guest.organization && (!/^[\p{L}\p{N} .,&'()-]{1,100}$/u.test(guest.organization))) {
          fail("organization", "affiliation must be 1 to 100 characters and contain no markup.");
        }
        const contactIsValid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(guest.email) ||
          /^\+?[\d ()-]{7,20}$/.test(guest.email);
        if (!contactIsValid) fail("contact", "provide a valid email address or phone number.");
        if (!/^[\p{L}\p{N} .,&'()/+-]{2,50}$/u.test(guest.role)) {
          fail("role", "role/topic is required and must be 2 to 50 characters.");
        }
        if (guest.accessNeeds.length > 500 || /[<>]/.test(guest.accessNeeds)) {
          fail("needs", "needs must be no more than 500 characters and contain no markup.");
        }
        const duplicateKey = `${guest.name.toLowerCase().replace(/\s+/g, " ")}|${guest.email.toLowerCase().replace(/\s+/g, "")}`;
        if (seenGuests.has(duplicateKey)) fail("name", "this guest duplicates another guest record.");
        seenGuests.add(duplicateKey);
      });
      if (guestErrors.length) {
        const errorElement = document.getElementById("error-externalGuests");
        if (errorElement) {
          errorElement.textContent = guestErrors.join(" ");
          errorElement.hidden = false;
        }
      }
    }

    if (!isValid && firstErrorElement) {
      if (step === null) {
        const invalidStep = Number(firstErrorElement.closest("[data-wizard-step]")?.dataset.wizardStep);
        if (invalidStep >= 1 && invalidStep <= 6) {
          state.activeWizardStep = invalidStep;
          updateWizardStepView();
        }
      }
      firstErrorElement.focus();
      firstErrorElement.scrollIntoView({ behavior: "smooth", block: "center" });
    }

    return isValid;
  }

  function clearFieldError(id) {
    const errEl = document.getElementById(`error-${id}`);
    const wrapEl = document.getElementById(`wrap-${id}`);
    let inputEl = document.getElementById(id);
    if (!inputEl) {
      if (id === "approvalDocs") inputEl = document.getElementById("dropzoneApproval");
      else if (id === "participantDocs") inputEl = document.getElementById("participantDocsUploader");
      else if (id === "approvers") inputEl = document.getElementById("approverList");
      else if (id === "targetDepartments") inputEl = document.querySelector(".ce-target-organization");
      else if (id === "highlyEncouragedYearLevels") inputEl = document.getElementById("attendanceHighlyEncouraged");
      else if (id === "facultyChips") inputEl = document.getElementById("facultySearchInput");
      else if (id === "facultyInCharge") inputEl = document.getElementById("facultyInChargeSearchInput");
    }
    if (errEl) {
      errEl.textContent = "";
      errEl.hidden = true;
    }
    if (wrapEl) {
      wrapEl.classList.remove("has-error");
      wrapEl.querySelectorAll(".ce-hint.ce-error-hint").forEach((hint) => {
        if (hint.dataset.normalHelper !== undefined) {
          hint.textContent = hint.dataset.normalHelper;
        }
        hint.classList.remove("ce-error-hint");
      });
    }
    if (inputEl) {
      inputEl.removeAttribute("aria-invalid");
      inputEl.classList.remove("has-error");
    }
  }

  function setFieldError(id, message) {
    clearFieldError(id);
    const errEl = document.getElementById(`error-${id}`);
    const wrapEl = document.getElementById(`wrap-${id}`);
    let inputEl = document.getElementById(id);
    if (!inputEl) {
      if (id === "participantDocs") inputEl = document.getElementById("participantDocsUploader");
      else if (id === "facultyInCharge") inputEl = document.getElementById("facultyInChargeSearchInput");
    }
    if (errEl) {
      errEl.textContent = message;
      errEl.hidden = false;
    }
    if (wrapEl) {
      wrapEl.classList.add("has-error");
    }
    if (inputEl) {
      inputEl.setAttribute("aria-invalid", "true");
      inputEl.classList.add("has-error");
    }
  }

  // 29. Save as Draft & Submit Event Handlers
  function serializeEvent(status) {
    const form = document.getElementById("createEventMainForm");
    const isDraft = String(status || "").toLowerCase().includes("draft");
    const persistedDocuments = (documents) => documents.filter((document) =>
      !isDraft || Boolean(document.url || document.downloadURL),
    );
    const selectedApprovalStages = getSelectedApprovalStages();
    const approvalSteps = String(status).trim().toLowerCase() === "draft"
      ? [...new Set(selectedApprovalStages
          .map((stage) => String(stage.id || stage.key || "").trim())
          .filter(Boolean))]
      : getApprovalStepsForSubmission();
    const sirAbelidaStage = selectedApprovalStages.find(isSirAbelidaApprovalStage);
    const sirAbelidaStepId = sirAbelidaStage
      ? String(sirAbelidaStage.id || sirAbelidaStage.key || "")
      : "";
    const autoBypassSirAbelida = reserveAutoApprovalEnabled &&
      status === "pending" &&
      !state.conflict &&
      sirAbelidaStepId &&
      approvalSteps.includes(sirAbelidaStepId);
    const approvalHistory = autoBypassSirAbelida
      ? [{
          stage: sirAbelidaStepId,
          stageLabel: String(sirAbelidaStage.name || sirAbelidaStage.label || ""),
          decision: "approved",
          note: "Automatically bypassed because no venue conflict was found.",
          decidedBy: "system",
          decidedByName: "RECOVIBE (automatic no-conflict bypass)",
          timestamp: Date.now(),
        }]
      : [];
    const firstPendingApprovalStep = approvalSteps.find(
      (step) => !autoBypassSirAbelida || step !== sirAbelidaStepId,
    ) || null;
    const approvalSnapshot = state.editingEventId
      ? {}
      : {
          approvalStages: selectedApprovalStages.map((stage, order) => ({
            id: String(stage.id || stage.key || `stage-${order + 1}`),
            name: String(stage.name || stage.label || `Stage ${order + 1}`).trim(),
            required: stage.required === true,
            reviewerName: String(stage.reviewerName || stage.reviewer || "").trim(),
            reviewerEmail: String(stage.reviewerEmail || "").trim().toLowerCase(),
            order,
            aliases: Array.isArray(stage.aliases)
              ? stage.aliases.filter((alias) => typeof alias === "string").map((alias) => alias.trim()).filter(Boolean)
              : [],
          })),
          approvalSteps,
          approvalCurrentStage: firstPendingApprovalStep,
          approvalCurrentStep: firstPendingApprovalStep
            ? approvalSteps.indexOf(firstPendingApprovalStep)
            : 0,
          approvalHistory,
          stagesSource: systemApprovalStagesSource,
        };
    const id = state.editingEventId || state.submissionEventId ||
      `${isOrganizerPage ? "org" : "tch"}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const nowISO = new Date().toISOString();

    const title = form?.eventName?.value.trim() || "Untitled Event";
    const date = form?.eventDate?.value || "";
    const dateEnd = form?.eventDateEnd?.value || (state.isReusingEvent ? "" : date);
    const recurrenceFrequency = String(form?.recurrenceFrequency?.value || "none");
    const recurrenceInterval = Number(form?.recurrenceInterval?.value || 1);
    const recurrenceStartDate = date;
    const previousRecurrence = state.recurrence || {};
    const sameRecurrenceSequence = previousRecurrence.enabled === true &&
      previousRecurrence.frequency === recurrenceFrequency &&
      Number(previousRecurrence.interval) === recurrenceInterval &&
      previousRecurrence.startDate === recurrenceStartDate;
    const recurrence = recurrenceFrequency === "none"
      ? null
      : {
          ...previousRecurrence,
          enabled: true,
          frequency: recurrenceFrequency,
          interval: recurrenceInterval,
          startDate: recurrenceStartDate,
          endDate: form?.recurrenceEndDate?.value || null,
          occurrenceCount: form?.recurrenceOccurrenceCount?.value
            ? Number(form.recurrenceOccurrenceCount.value)
            : null,
          occurrencesCompleted: sameRecurrenceSequence
            ? Number(previousRecurrence.occurrencesCompleted || 0)
            : 0,
          nextOccurrenceDate: sameRecurrenceSequence
            ? previousRecurrence.nextOccurrenceDate || recurrenceStartDate
            : recurrenceStartDate,
          publicationAuthorized: sameRecurrenceSequence &&
            previousRecurrence.publicationAuthorized === true,
        };
    const dailyScheduleType = form?.dailySchedule?.value ||
      (state.isReusingEvent ? "" : "Same time each day");
    const dailySchedules = dailyScheduleType === "Different time by day" ? collectDailySchedules() : [];

    let effectiveTimeStart = form?.timeStart?.value || "";
    let effectiveTimeEnd = form?.timeEnd?.value || "";
    if (dailyScheduleType === "Different time by day" && dailySchedules.length > 0) {
      effectiveTimeStart = dailySchedules[0].timeStart || "";
      effectiveTimeEnd = dailySchedules[0].timeEnd || "";
    }

    const venue = form?.venue?.value || "";
    const isInsideOtherVenue = getSelectedVenues().some(
      (name) => name.trim().toLowerCase() === "others | inside pup",
    );
    const customVenueAddress = isInsideOtherVenue
      ? getInsideRoomNumbers().join(", ")
      : form?.customVenueAddress?.value.trim() || "";
    const capacityValue = form?.maxCapacity?.value.trim() || "";
    const maxCapacity = capacityValue ? Number(capacityValue) : null;
    const outsideGuests = Boolean(form?.outsideGuests?.checked);

    const rawPhone = (form?.contactPhone?.value || "").trim();
    const cleanPhone = rawPhone === "09" ? "" : rawPhone;

    // Clean bulleted lists for Key Details and Requirements
    const cleanKeyDetails = form?.keyDetails?.value
      .split("\n")
      .map((s) => s.trim().replace(/^[•\-\*]\s*/, ""))
      .filter(Boolean) || [];

    const cleanRequirements = form?.requirements?.value
      .split("\n")
      .map((s) => s.trim().replace(/^[•\-\*]\s*/, ""))
      .filter(Boolean) || [];
    const targetAudienceValue = form?.targetAudience?.value || state.targetAudience;
    const targetAudience = state.isReusingEvent && !targetAudienceValue
      ? ""
      : normalizeTargetAudience(targetAudienceValue);
    const targetDepartments = targetAudience === "Open to All"
      ? []
      : getSelectedTargetDepartments();
    const targetOrganizations = targetAudience === "Open to All"
      ? []
      : getSelectedTargetOrganizations();
    const attendanceRequirement =
      normalizeAttendanceRequirement(form?.attendanceRequirement?.value) || "optional";
    const attendanceTargetYearLevels = resolveAttendanceTargetYearLevels();
    const attendanceHighlyEncouraged =
      Boolean(form?.attendanceHighlyEncouraged?.checked);
    const highlyEncouragedYearLevels = attendanceHighlyEncouraged
      ? getSelectedHighlyEncouragedYearLevels()
      : [];
    state.targetDepartments = targetDepartments;
    state.attendanceRequirement = attendanceRequirement;
    state.attendanceTargetYearLevels = attendanceTargetYearLevels;
    state.attendanceHighlyEncouraged = attendanceHighlyEncouraged;
    state.highlyEncouragedYearLevels = highlyEncouragedYearLevels;

    return {
      id,
      eventId: id,
      title,
      eventName: title,
      organizer: readOnlyOrganizerValue,
      organizerName: readOnlyOrganizerValue,
      organizerId: userIdentifier,
      createdBy: userIdentifier,
      creatorRole: currentRole,
      source: form?.eventSource?.value || (state.isReusingEvent ? "" : defaultEventSource),
      eventSource: form?.eventSource?.value || (state.isReusingEvent ? "" : defaultEventSource),
      categories: [...state.selectedCategories],
      category: state.selectedCategories.join(", "),
      targetAudience,
      targetOrgs: targetOrganizations,
      targetOrganizations,
      targetYear: form?.targetYear?.value || (state.isReusingEvent ? "" : "All Levels"),
      targetYearLevels: [...state.targetYearLevels],
      targetDepartments,
      targetSections: [...state.targetSections],
      date,
      dateISO: date,
      dateStart: date,
      dateEnd: dateEnd,
      endDate: dateEnd,
      endDateISO: dateEnd,
      recurrence,
      dailySchedule: dailyScheduleType,
      dailySchedules,
      timeStart: effectiveTimeStart,
      timeEnd: effectiveTimeEnd,
      time: effectiveTimeStart && effectiveTimeEnd ? `${effectiveTimeStart} - ${effectiveTimeEnd}` : "",
      venue,
      location: venue,
      customVenueName: form?.customVenueName?.value.trim() || "",
      customVenueAddress,
      venueName: form?.customVenueName?.value.trim() || "",
      venueAddress: customVenueAddress,
      building: form?.customVenueName?.value.trim() || "",
      roomNumber: customVenueAddress,
      onlineMeetingLink: form?.onlineMeetingLink?.value.trim() || "",
      meetingLink: form?.onlineMeetingLink?.value.trim() || "",
      maxCapacity,
      capacity: maxCapacity,
      openSlots: maxCapacity,
      slots: maxCapacity,
      registrationStart: form?.registrationStart?.value || "",
      registrationEnd: form?.registrationEnd?.value || form?.registrationDeadline?.value || "",
      registrationDeadline: form?.registrationEnd?.value || form?.registrationDeadline?.value || "",
      registrationEnabled,
      attendanceRequirement,
      attendanceTargetYearLevels,
      attendanceRequired: attendanceRequirement === "required",
      attendanceHighlyEncouraged,
      highlyEncouragedYearLevels,
      weatherContingency: form?.weatherContingency?.value || "",
      venueType: form?.weatherContingency?.value || "",
      description: form?.description?.value.trim() || "",
      rationale: form?.rationale?.value.trim() || "",
      keyDetails: cleanKeyDetails,
      objectives: cleanKeyDetails,
      requirements: cleanRequirements,
      ...(isOrganizerPage
        ? {
            facultyInCharge: state.facultyInCharge
              ? { ...state.facultyInCharge }
              : null,
          }
        : {}),
      participatingFaculty: [...state.participatingFaculty],
      contactPerson: {
        name: form?.contactName?.value.trim() || "",
        email: form?.contactEmail?.value.trim() || "",
        phone: cleanPhone,
      },
      contactName: form?.contactName?.value.trim() || "",
      contactEmail: form?.contactEmail?.value.trim() || "",
      contactPhone: cleanPhone,
      participantDocuments: persistedDocuments(state.participantDocs),
      attachments: persistedDocuments(state.participantDocs),
      approvalDocuments: persistedDocuments(state.adminDocuments),
      adminDocuments: persistedDocuments(state.adminDocuments),
      isCollaboration: Boolean(state.isCollaboration),
      partnerOrganizations: [...(state.partnerOrganizations || [])],
      collaborationNotes: form?.collaborationNotes?.value.trim() || state.collaborationNotes || "",
      externalGuests: collectExternalGuests(),
      outsideGuests: Boolean((state.externalGuests && state.externalGuests.length > 0) || outsideGuests || state.outsideGuests),
      approvers: isOrganizerPage
        ? selectedApprovalStages.map((stage) => stage.id)
        : [...state.selectedApprovers],
      ...approvalSnapshot,
      status, // "Draft", "Pending Approval", or "Published"
      createdAt: nowISO,
      updatedAt: nowISO,
      hap1Approved: false,
      hap2Approved: false,
      hap3Approved: false,
    };
  }

  function serializeFormForServer(status) {
    const payload = serializeEvent(status);
    payload.favorite = Boolean(state.addAsFavorite);
    ["id", "eventId", "organizer", "organizerName", "organizerId", "organizerUid",
      "createdBy", "createdByRole", "creatorRole", "source"].forEach((key) => delete payload[key]);
    payload.status = String(status).trim().toLowerCase();

    const validStageIds = new Set(
      getFormApprovalStageOptions()
        .map((stage) => String(stage.id || "").trim())
        .filter(Boolean),
    );
    const selectedStageIds = [...new Set(
      getSelectedApprovalStages()
        .map((stage) => String(stage.id || stage.key || "").trim())
        .filter((stageId) => stageId && validStageIds.has(stageId)),
    )];
    const venueNames = getSelectedVenues()
      .map((venue) => String(venue || "").trim())
      .filter(Boolean);
    payload.venue = String(payload.venue || venueNames[0] || "");
    payload.location = String(payload.location || payload.venue || "");
    payload.venues = venueNames;
    payload.maxCapacity = Number.isFinite(payload.maxCapacity) ? payload.maxCapacity : null;
    payload.capacity = payload.maxCapacity;
    payload.openSlots = payload.maxCapacity;
    payload.slots = payload.maxCapacity;

    const contactPerson = payload.contactPerson && typeof payload.contactPerson === "object"
      ? payload.contactPerson
      : {};
    payload.contactPerson = {
      name: String(contactPerson.name ?? payload.contactName ?? ""),
      email: String(contactPerson.email ?? payload.contactEmail ?? ""),
      phone: String(contactPerson.phone ?? payload.contactPhone ?? ""),
    };
    payload.contactName = String(payload.contactName ?? payload.contactPerson.name ?? "");
    payload.contactEmail = String(payload.contactEmail ?? payload.contactPerson.email ?? "");
    payload.contactPhone = String(payload.contactPhone ?? payload.contactPerson.phone ?? "");

    payload.approvers = selectedStageIds;
    payload.approvalSteps = [...new Set(
      (Array.isArray(payload.approvalSteps) ? payload.approvalSteps : selectedStageIds)
        .map((stageId) => String(stageId || "").trim())
        .filter((stageId) => stageId && validStageIds.has(stageId) &&
          selectedStageIds.includes(stageId)),
    )];
    const seenStageIds = new Set();
    payload.approvalStages = (Array.isArray(payload.approvalStages) ? payload.approvalStages : [])
      .filter((stage) => {
        if (!stage || typeof stage !== "object" || Array.isArray(stage)) return false;
        const stageId = String(stage.id || "").trim();
        if (!selectedStageIds.includes(stageId) || seenStageIds.has(stageId)) return false;
        seenStageIds.add(stageId);
        return true;
      });
    if (state.draftId) payload.draftId = state.draftId;
    if (state.firestoreDraftId) payload.firestoreDraftId = state.firestoreDraftId;
    return sanitizeDraftValue(payload);
  }

  function getDraftErrorDetails(error) {
    return {
      code: error?.code ?? null,
      message: error?.message || String(error),
      error,
    };
  }

  function isDraftCallableUnavailable(error) {
    const code = String(error?.code || "").trim().toLowerCase().replace(/^functions\//, "");
    const message = String(error?.message || error || "").toLowerCase();
    return ["internal", "unavailable", "deadline-exceeded", "unknown"].includes(code) ||
      /cors|failed to fetch|network|preflight|load failed/.test(message);
  }

  async function saveDraftDirectlyToFirestore(draftPayload) {
    const user = auth?.currentUser;
    if (!db || !user) {
      throw new Error("Firestore and a signed-in user are required to save this draft directly.");
    }

    const existingDocumentId = String(
      state.firestoreDraftId ||
      state.editingEventId ||
      state.submissionEventId ||
      "",
    ).trim();
    const organizationCode = getCurrentApprovalOrganizationCode();
    const firestoreRef = existingDocumentId
      ? doc(db, "events", existingDocumentId)
      : doc(collection(db, "events"));
    const firestoreDraftId = firestoreRef.id;
    const firestoreDraftPayload = sanitizeDraftValue({
      ...draftPayload,
      id: firestoreDraftId,
      eventId: firestoreDraftId,
      status: "draft",
      approvalStatus: "draft",
      organizerUid: user.uid,
      organizerId: user.uid,
      createdBy: user.uid,
      createdByRole: currentRole === "Event Organizer" ? "event_organizer" : "teacher",
      creatorRole: currentRole,
      ...(organizationCode
        ? {
            organizationCode,
            organizerOrganization: organizationCode,
            orgCode: organizationCode,
            orgId: organizationCode,
            organization: organizationCode,
            organizationName: organizationCode,
            organizerOrg: organizationCode,
          }
        : {}),
      ...(draftPayload.eventSource ? { source: draftPayload.eventSource } : {}),
      startAt: `${draftPayload.date || ""} ${draftPayload.timeStart || ""}`.trim(),
      endAt: `${draftPayload.dateEnd || draftPayload.date || ""} ${draftPayload.timeEnd || ""}`.trim(),
    });
    const firestoreWrite = {
      ...firestoreDraftPayload,
      updatedAt: serverTimestamp(),
      ...(existingDocumentId ? {} : { createdAt: serverTimestamp() }),
    };
    await setDoc(firestoreRef, firestoreWrite, { merge: true });
    state.firestoreDraftId = firestoreDraftId;

    let draftId = "";
    if (rtdb) {
      const requestedDraftId = state.draftId || firestoreDraftId;
      try {
        const draftRef = ref(rtdb, `drafts/${user.uid}/${requestedDraftId}`);
        const existingDraftSnapshot = await get(draftRef);
        const existingDraft = existingDraftSnapshot.exists()
          ? existingDraftSnapshot.val()
          : null;
        const now = Date.now();
        await set(draftRef, sanitizeDraftValue({
          ...draftPayload,
          draftId: requestedDraftId,
          firestoreDraftId,
          eventId: firestoreDraftId,
          name: String(draftPayload.eventName || draftPayload.title || "Untitled Event").slice(0, 120),
          status: "draft",
          organizerUid: user.uid,
          organizerName: String(readOnlyOrganizerValue || ""),
          createdByRole: "organizer",
          createdAt: typeof existingDraft?.createdAt === "number"
            ? existingDraft.createdAt
            : now,
          updatedAt: now,
        }));
        draftId = requestedDraftId;
        state.draftId = draftId;
      } catch (error) {
        console.error("[CreateEvent] Firestore draft saved, but Realtime Database sync failed:", getDraftErrorDetails(error));
      }
    }

    return { draftId, firestoreDraftId };
  }

  async function saveDraftWithFallback() {
    const draftPayload = serializeFormForServer("draft");
    if (functions) {
      try {
        const saveDraftFn = httpsCallable(functions, "saveEventDraft");
        const result = await saveDraftFn(draftPayload);
        const draftId = result?.data?.draftId;
        if (!draftId) throw new Error("The draft could not be saved.");
        state.draftId = String(draftId);
        state.firestoreDraftId = String(
          result?.data?.firestoreDraftId ||
          result?.data?.eventId ||
          state.firestoreDraftId ||
          "",
        ) || null;
        return {
          draftId: state.draftId,
          firestoreDraftId: state.firestoreDraftId,
        };
      } catch (error) {
        if (!isDraftCallableUnavailable(error)) throw error;
        console.warn("[CreateEvent] saveEventDraft callable unavailable; using Firestore fallback:", getDraftErrorDetails(error));
      }
    }
    return saveDraftDirectlyToFirestore(draftPayload);
  }

  function persistEvent(eventObj) {
    writeEventToLocalStorage(eventObj);
  }

  function writeEventToLocalStorage(eventObj) {
    const list = readJSON(storageKeyEvents, []);
    const idx = list.findIndex((ev) => String(ev.id || ev.eventId) === String(eventObj.id));

    if (idx >= 0) {
      list[idx] = { ...list[idx], ...eventObj, updatedAt: new Date().toISOString() };
    } else {
      list.unshift(eventObj);
    }

    const saved = writeJSON(storageKeyEvents, list);

    // Also mirror to global RECOVIBE_EVENTS for student feed compatibility if approved/published
    if (eventObj.status === "Published") {
      const studentEvents = readJSON("recovibeEvents", []);
      const existingIndex = studentEvents.findIndex((ev) => String(ev.id || ev.eventId) === String(eventObj.id));
      if (existingIndex >= 0) {
        studentEvents[existingIndex] = { ...studentEvents[existingIndex], ...eventObj };
      } else {
        studentEvents.unshift(eventObj);
      }
      writeJSON("recovibeEvents", studentEvents);
    }
    return saved;
  }

  // 30. Restore a rejected proposal as a new submission for review.
  const resubmitEventId = urlParams.get("resubmit");
  let resubmitEvent = null;
  if (resubmitEventId) {
    try {
      const savedProposal = sessionStorage.getItem("recovibeProposalResubmit");
      const proposal = savedProposal ? JSON.parse(savedProposal) : null;
      const ownerIds = [proposal?.organizerUid, proposal?.organizerId, proposal?.createdBy]
        .filter(Boolean)
        .map(String);
      if (
        !proposal ||
        String(proposal.eventId || proposal.id) !== resubmitEventId ||
        !ownerIds.includes(String(userIdentifier))
      ) {
        throw new Error("The proposal could not be verified for this organizer.");
      }
      resubmitEvent = proposal;
      sessionStorage.removeItem("recovibeProposalResubmit");
    } catch (error) {
      console.error("Could not restore proposal details for resubmission:", error);
      showToast(safeUserFacingErrorMessage(error.message) || "Could not load this proposal for resubmission.");
    }
  }

  // 31. Check Query Param for Direct Edit Mode (?eventId=xxx)
  const queryEventId = urlParams.get("eventId");
  if (queryEventId) {
    const past = loadCurrentUserEvents();
    const target = past.find((ev) => String(ev.id || ev.eventId) === String(queryEventId));
    if (target) {
      state.editingEventId = queryEventId;
      state.mode = "new";
      state.selectedCategories = Array.isArray(target.categories) ? [...target.categories] : [];
      state.participatingFaculty = Array.isArray(target.participatingFaculty) ? [...target.participatingFaculty] : [];
      const savedFacultyInCharge = target.facultyInCharge || target.faculty_in_charge || null;
      state.facultyInCharge = savedFacultyInCharge && typeof savedFacultyInCharge === "object"
        ? { ...savedFacultyInCharge }
        : savedFacultyInCharge
          ? { id: String(savedFacultyInCharge), name: String(savedFacultyInCharge) }
          : null;
      const savedParticipantDocuments = Array.isArray(target.participantDocuments)
        ? target.participantDocuments
        : Array.isArray(target.attachments)
          ? target.attachments
          : [];
      state.participantDocs = [...savedParticipantDocuments];
      state.adminDocuments = Array.isArray(target.adminDocuments)
        ? target.adminDocuments.filter((item) => item && typeof item === "object" && item.slot)
        : Array.isArray(target.approvalDocuments)
          ? target.approvalDocuments.filter((item) => item && typeof item === "object" && item.slot)
          : [];
      state.deadlineManuallyEdited = true;
      state.targetAudience = normalizeTargetAudience(target.targetAudience);
      state.targetDepartments = Array.isArray(target.targetDepartments) ? [...target.targetDepartments] : [];
      state.targetYearLevels = Array.isArray(target.targetYearLevels)
        ? [...target.targetYearLevels]
        : target.targetYear && target.targetYear !== "All Levels"
          ? String(target.targetYear).split(",").map((year) => year.trim()).filter((year) => TARGET_YEARS.includes(year))
          : [];
      state.targetSections = normalizeTargetSections(target.targetSections);
      state.attendanceRequirement = attendanceRequirementForEvent(target);
      state.attendanceHighlyEncouraged = attendanceHighlyEncouragedForEvent(target);
      state.attendanceTargetYearLevels = attendanceTargetYearLevelsForEvent(target);
      state.highlyEncouragedYearLevels = highlyEncouragedYearLevelsForEvent(target);
      if (state.attendanceRequirement === "required" &&
          state.targetYearLevels.length === 0 &&
          state.attendanceTargetYearLevels.length > 0) {
        state.targetYearLevels = [...state.attendanceTargetYearLevels];
      }
      state.isCollaboration = target.isCollaboration !== undefined ? Boolean(target.isCollaboration) : Boolean(Array.isArray(target.partnerOrganizations) && target.partnerOrganizations.length > 0);
      state.partnerOrganizations = Array.isArray(target.partnerOrganizations) ? [...target.partnerOrganizations] : [];
      state.collaborationNotes = target.collaborationNotes || "";
      state.externalGuests = Array.isArray(target.externalGuests) ? [...target.externalGuests] : [];
      state.outsideGuests = Boolean((state.externalGuests && state.externalGuests.length > 0) || target.outsideGuests);
      state.recurrence = target.recurrence && typeof target.recurrence === "object"
        ? { ...target.recurrence }
        : null;
      if (Array.isArray(target.approvers)) {
        const administrativeStage = getFormApprovalStageOptions().find(isSirAbelidaApprovalStage);
        const administrativeStageIds = new Set(
          administrativeStage
            ? [
                administrativeStage.id,
                administrativeStage.key,
                administrativeStage.name,
                administrativeStage.reviewer,
                administrativeStage.reviewerName,
                ...(administrativeStage.aliases || []),
              ].map((value) => String(value || "").trim().toLowerCase().replace(/[^a-z0-9]/g, ""))
            : [],
        );
        state.selectedApprovers = target.approvers.filter((stageId) =>
          reserveAutoApprovalEnabled ||
          !administrativeStageIds.has(String(stageId).trim().toLowerCase().replace(/[^a-z0-9]/g, "")),
        );
      }
    }
  }

  // Initial Run
  render();
  renderAdminDocuments();
  renderApprovers();

  if (resubmitEvent) {
    state.editingEventId = null;
    state.submissionEventId = String(resubmitEvent.eventId || resubmitEvent.id || resubmitEventId);
    prefillFormFromEvent(resubmitEvent, true);
  }

  if (state.editingEventId) {
    const past = loadCurrentUserEvents();
    const target = past.find((ev) => String(ev.id || ev.eventId) === String(state.editingEventId));
    if (target) {
      const form = document.getElementById("createEventMainForm");
      if (form) {
        if (form.eventName) form.eventName.value = target.title || target.eventName || "";
        if (form.eventSource) form.eventSource.value = normalizeEventSource(target.source);
        if (form.targetYear) form.targetYear.value = state.targetYearLevels.join(", ") || "All Levels";
        if (form.targetAudience) form.targetAudience.value = state.targetAudience;
        renderTargetSectionTags();
        if (form.isCollaboration) form.isCollaboration.checked = state.isCollaboration;
        if (form.collaborationNotes) form.collaborationNotes.value = state.collaborationNotes;
        renderPartnerOrgList();
        renderExternalGuestCards();
        if (form.eventDate) form.eventDate.value = target.date || target.dateISO || target.eventDate || "";
        if (form.eventDateEnd) {
          form.eventDateEnd.value = target.dateEnd || target.endDate || target.endDateISO || form.eventDate.value;
          form.eventDateEnd.min = form.eventDate.value;
        }
        if (form.recurrenceFrequency) {
          form.recurrenceFrequency.value = target.recurrence?.enabled
            ? String(target.recurrence.frequency || "none")
            : "none";
        }
        if (form.recurrenceInterval) {
          form.recurrenceInterval.value = String(target.recurrence?.interval || 1);
        }
        if (form.recurrenceEndDate) {
          form.recurrenceEndDate.value = target.recurrence?.endDate || "";
          form.recurrenceEndDate.min = form.eventDate?.value || "";
        }
        if (form.recurrenceOccurrenceCount) {
          form.recurrenceOccurrenceCount.value = target.recurrence?.occurrenceCount == null
            ? ""
            : String(target.recurrence.occurrenceCount);
        }
        if (form.dailySchedule) {
          form.dailySchedule.value = target.dailySchedule || "Same time each day";
        }
        handleDailyScheduleToggle();
        if (form.dailySchedule && form.dailySchedule.value === "Different time by day" && Array.isArray(target.dailySchedules)) {
          renderDailyScheduleRows();
          target.dailySchedules.forEach((ds) => {
            const row = document.querySelector(`.ce-daily-schedule-row[data-date="${ds.date}"]`);
            if (row) {
              const s = row.querySelector(".ce-daily-start-input");
              const e = row.querySelector(".ce-daily-end-input");
              if (s && ds.timeStart) s.value = ds.timeStart;
              if (e && ds.timeEnd) e.value = ds.timeEnd;
            }
          });
        }
        if (form.timeStart && target.timeStart) form.timeStart.value = target.timeStart;
        if (form.timeEnd && target.timeEnd) form.timeEnd.value = target.timeEnd;
        if (form.venue && target.venue) form.venue.value = target.venue;
        if (form.customVenueName && (target.customVenueName || target.venueName || target.building)) {
          form.customVenueName.value = target.customVenueName || target.venueName || target.building || "";
        }
        if (form.customVenueAddress && (target.customVenueAddress || target.venueAddress || target.roomNumber)) {
          form.customVenueAddress.value = target.customVenueAddress || target.venueAddress || target.roomNumber || "";
        }
        if (form.onlineMeetingLink && (target.onlineMeetingLink || target.meetingLink)) {
          form.onlineMeetingLink.value = target.onlineMeetingLink || target.meetingLink || "";
        }
        if (form.maxCapacity && target.maxCapacity) form.maxCapacity.value = target.maxCapacity;
        if (form.weatherContingency) form.weatherContingency.value = target.weatherContingency || target.venueType || "";
        if (form.registrationStart && target.registrationStart) form.registrationStart.value = target.registrationStart;
        if (form.registrationEnd) form.registrationEnd.value = target.registrationEnd || target.registrationDeadline || "";
        if (form.registrationDeadline) form.registrationDeadline.value = target.registrationEnd || target.registrationDeadline || "";
        if (form.description && target.description) form.description.value = target.description;
        if (form.rationale && target.rationale) form.rationale.value = target.rationale;

        if (form.keyDetails) {
          if (Array.isArray(target.keyDetails) && target.keyDetails.length) {
            form.keyDetails.value = target.keyDetails.map((k) => "• " + String(k).replace(/^[•\-\*]\s*/, "")).join("\n");
          } else if (typeof target.keyDetails === "string" && target.keyDetails) {
            form.keyDetails.value = target.keyDetails;
          } else {
            form.keyDetails.value = "• ";
          }
        }

        if (form.requirements) {
          if (Array.isArray(target.requirements) && target.requirements.length) {
            form.requirements.value = target.requirements.map((r) => "• " + String(r).replace(/^[•\-\*]\s*/, "")).join("\n");
          } else if (typeof target.requirements === "string" && target.requirements) {
            form.requirements.value = target.requirements;
          } else {
            form.requirements.value = "• ";
          }
        }

        if (form.contactName) form.contactName.value = target.contactPerson?.name || target.contactName || "";
        if (form.contactEmail) form.contactEmail.value = target.contactPerson?.email || target.contactEmail || "";
        if (form.contactPhone) {
          const ph = String(target.contactPerson?.phone || target.contactPhone || "");
          const digits = ph.replace(/\D/g, "");
          let suffix = digits;
          if (digits.startsWith("09")) suffix = digits.slice(2);
          else if (digits.startsWith("63")) {
            suffix = digits.slice(2);
            if (suffix.startsWith("9")) suffix = suffix.slice(1);
          } else if (digits.startsWith("0")) suffix = digits.slice(1);
          else if (digits.startsWith("9") && digits.length >= 10) suffix = digits.slice(1);
          form.contactPhone.value = `09${suffix.slice(0, 9)}`;
        }

        checkVenueCapacityHint();
        updateAllReadinessChecks();
        updateLivePreview();
        updateDescCounter();
        updateRationaleCounter();
        renderApprovers();
      }
    }
  }
})();
