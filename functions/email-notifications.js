const admin = require("firebase-admin");
const crypto = require("crypto");
const nodemailer = require("nodemailer");
const { defineSecret } = require("firebase-functions/params");
const { onValueWritten, onValueCreated } = require("firebase-functions/v2/database");
const { onDocumentWritten } = require("firebase-functions/v2/firestore");
const { onSchedule } = require("firebase-functions/v2/scheduler");

const REGION = "asia-southeast1";
const APP_URL = "https://recovibe-v1.web.app/";
const LOCK_TIMEOUT_MS = 15 * 60 * 1000;
const MAIL_USER = defineSecret("MAIL_USER");
const MAIL_PASS = defineSecret("MAIL_PASS");
let cachedTransporter;
let cachedTransporterUsername;
let cachedTransporterPassword;

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "\"": "&quot;",
    "'": "&#39;",
  })[character]);
}

function formatEmailTimestamp(value) {
  let date;
  if (typeof value?.toDate === "function") date = value.toDate();
  else if (typeof value?.toMillis === "function") date = new Date(value.toMillis());
  else if (value instanceof Date) date = value;
  else if (typeof value === "number") date = new Date(value);
  else if (typeof value === "string" && value.trim()) {
    const numeric = Number(value);
    date = Number.isFinite(numeric) ? new Date(numeric) : new Date(value);
  } else if (typeof value?.seconds === "number") date = new Date(value.seconds * 1000);
  if (!date || Number.isNaN(date.getTime())) date = new Date();
  return date.toLocaleString("en-PH", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Asia/Manila",
  });
}

async function sendEmail({ to, subject, title, message, timestamp, details }) {
  const username = MAIL_USER.value();
  const password = MAIL_PASS.value();
  if (!username || !password) throw new Error("MAIL_USER and MAIL_PASS secrets are required.");
  if (!cachedTransporter || cachedTransporterUsername !== username ||
      cachedTransporterPassword !== password) {
    cachedTransporter = nodemailer.createTransport({
      service: "gmail",
      auth: { user: username, pass: password },
      connectionTimeout: 15000,
      greetingTimeout: 15000,
      socketTimeout: 30000,
    });
    cachedTransporterUsername = username;
    cachedTransporterPassword = password;
  }
  const appUrl = process.env.RECOVIBE_APP_URL || APP_URL;
  const safeTitle = escapeHtml(title);
  const safeMessage = escapeHtml(message).replace(/\r?\n/g, "<br>");
  const safeDetails = details
    ? `<div style="margin:18px 0;padding:14px 16px;background:#f3f6fb;border-radius:8px;white-space:pre-line">${escapeHtml(details)}</div>`
    : "";
  await cachedTransporter.sendMail({
    from: `"RecoVibe" <${username}>`,
    to,
    subject,
    text: `${title}\n\n${message}${details ? `\n\n${details}` : ""}\n\nReceived: ${formatEmailTimestamp(timestamp)}\nOpen RecoVibe: ${appUrl}`,
    html: [
      '<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;color:#172033">',
      '<div style="background:#163b73;padding:22px 26px;color:#fff;border-radius:10px 10px 0 0">',
      '<div style="font-size:13px;letter-spacing:1px;text-transform:uppercase;opacity:.85">RecoVibe</div>',
      `<h1 style="font-size:22px;margin:10px 0 0">${safeTitle}</h1></div>`,
      '<div style="padding:24px 26px;border:1px solid #e4e9f1;border-top:0;border-radius:0 0 10px 10px">',
      `<p style="font-size:15px;line-height:1.6;margin-top:0">${safeMessage}</p>`,
      safeDetails,
      `<p style="font-size:12px;color:#64748b">Received ${escapeHtml(formatEmailTimestamp(timestamp))}</p>`,
      `<a href="${escapeHtml(appUrl)}" style="display:inline-block;margin-top:8px;padding:12px 18px;background:#163b73;color:#fff;text-decoration:none;border-radius:6px;font-weight:bold">Open RecoVibe</a>`,
      '<p style="font-size:12px;color:#64748b;margin:22px 0 0">This is an automated notification from RecoVibe.</p>',
      "</div></div>",
    ].join(""),
  });
}

function deliveryRef(key) {
  const id = crypto.createHash("sha256").update(String(key)).digest("hex");
  return admin.database().ref(`emailDelivery/${id}`);
}

async function claimDelivery(key) {
  const ref = deliveryRef(key);
  const now = Date.now();
  const result = await ref.transaction((current) => {
    if (current?.emailSent === true || current?.reminderSent === true) return;
    if (current?.sending === true && Number(current.startedAt) > now - LOCK_TIMEOUT_MS) return;
    return {
      sending: true,
      startedAt: now,
      deliveryType: String(key).split(":")[0].slice(0, 40),
    };
  });
  return { ref, claimed: result.committed };
}

async function sendOnce(key, email, sentFlag = "emailSent") {
  const { ref, claimed } = await claimDelivery(key);
  if (!claimed) return false;
  try {
    await sendEmail(email);
    await ref.update({
      sending: false,
      [sentFlag]: true,
      sentAt: Date.now(),
      lastError: null,
    });
    return true;
  } catch (error) {
    await ref.update({
      sending: false,
      lastError: String(error?.message || error).slice(0, 500),
      failedAt: Date.now(),
    });
    throw error;
  }
}

async function getUserEmail(uid) {
  const user = (await admin.database().ref(`users/${uid}`).once("value")).val() || {};
  const email = String(user.email || "").trim();
  if (!email) throw new Error(`No email address is stored at users/${uid}/email.`);
  return email;
}

async function mirrorRtdbNotification(snapshot, uid, notificationId) {
  const notification = snapshot.val() || {};
  if (notification.emailSent === true) return null;
  const email = await getUserEmail(uid);
  const contentHash = crypto.createHash("sha256")
    .update(JSON.stringify([
      notification.title || "",
      notification.message || notification.body || "",
      notification.type || "",
      notification.createdAt || notification.timestamp || notification.at || "",
    ]))
    .digest("hex");
  const key = `rtdb-notification:${uid}:${notificationId}:${contentHash}`;
  const { ref, claimed } = await claimDelivery(key);
  if (!claimed) return null;
  const title = String(notification.title || "RecoVibe notification");
  const message = String(notification.message || notification.body || "You have a new notification in RecoVibe.");
  await snapshot.ref.update({ emailSending: true, emailError: null });
  try {
    await sendEmail({
      to: email,
      subject: title,
      title,
      message,
      timestamp: notification.createdAt || notification.timestamp || notification.at,
    });
    await Promise.all([
      snapshot.ref.update({
        emailSending: false,
        emailSent: true,
        emailSentAt: Date.now(),
        emailError: null,
      }),
      ref.update({ sending: false, emailSent: true, sentAt: Date.now(), lastError: null }),
    ]);
  } catch (error) {
    await Promise.all([
      snapshot.ref.update({
        emailSending: false,
        emailError: String(error?.message || error).slice(0, 500),
      }),
      ref.update({
        sending: false,
        lastError: String(error?.message || error).slice(0, 500),
        failedAt: Date.now(),
      }),
    ]);
    throw error;
  }
  return null;
}

function notificationPayloadChanged(before, after) {
  if (!before) return true;
  return ["title", "message", "body", "type", "createdAt", "timestamp", "at"]
    .some((key) => JSON.stringify(before[key] ?? null) !== JSON.stringify(after?.[key] ?? null));
}

const emailRtdbNotifications = onValueWritten({
  ref: "/notifications/{uid}/{notificationId}",
  region: REGION,
  secrets: [MAIL_USER, MAIL_PASS],
  retry: true,
}, async (event) => {
  const before = event.data.before.exists() ? event.data.before.val() || {} : null;
  const after = event.data.after;
  if (!after.exists()) return null;
  const notification = after.val() || {};
  const resetForNewDelivery = before?.emailSent === true && notification.emailSent !== true;
  if (notification.emailSent === true ||
      (!notificationPayloadChanged(before, notification) && !resetForNewDelivery)) return null;
  return mirrorRtdbNotification(after, event.params.uid, event.params.notificationId);
});

const emailFirestoreNotifications = onDocumentWritten({
  document: "notifications/{notificationId}",
  region: REGION,
  secrets: [MAIL_USER, MAIL_PASS],
  retry: true,
}, async (event) => {
  if (event.data.before.exists || !event.data.after.exists) return null;
  const notification = event.data.after.data() || {};
  if (notification.emailSent === true) return null;
  const uid = String(notification.recipientUid || notification.uid || "");
  if (!uid) throw new Error(`Firestore notification ${event.params.notificationId} has no recipientUid.`);
  const email = await getUserEmail(uid);
  const key = `firestore-notification:${event.params.notificationId}`;
  const { ref, claimed } = await claimDelivery(key);
  if (!claimed) return null;
  try {
    await sendEmail({
      to: email,
      subject: String(notification.title || "RecoVibe notification"),
      title: String(notification.title || "RecoVibe notification"),
      message: String(notification.message || notification.body || "You have a new notification in RecoVibe."),
      timestamp: notification.createdAt || notification.timestamp,
    });
    await Promise.all([
      event.data.after.ref.update({ emailSent: true, emailSentAt: Date.now() }),
      ref.update({ sending: false, emailSent: true, sentAt: Date.now(), lastError: null }),
    ]);
  } catch (error) {
    await ref.update({
      sending: false,
      lastError: String(error?.message || error).slice(0, 500),
      failedAt: Date.now(),
    });
    throw error;
  }
  return null;
});

function roleMatches(value, expected) {
  const values = Array.isArray(value)
    ? value
    : value && typeof value === "object"
      ? Object.values(value)
      : [value];
  return values.some((item) => {
    const role = String(item || "").trim().toLowerCase().replace(/[\s_-]+/g, "");
    if (expected === "admin") return role === "admin" || role === "superadmin";
    if (expected === "teacher") return role === "teacher" || role === "faculty";
    return role === expected.replace(/[\s_-]+/g, "");
  });
}

async function getRoleUids(role) {
  const roles = (await admin.database().ref("roles").once("value")).val() || {};
  return Object.entries(roles).filter(([, value]) => roleMatches(value, role)).map(([uid]) => uid);
}

async function createNotificationOnce(uid, notificationId, notification) {
  const ref = admin.database().ref(`notifications/${uid}/${notificationId}`);
  const result = await ref.transaction((current) => current == null ? notification : undefined);
  return result.committed;
}

function isAdviserStage(key, member) {
  const normalized = String(key || "").toLowerCase().replace(/[\s_-]+/g, "");
  const label = String(member?.label || member?.name || member?.reviewer || "").toLowerCase();
  return normalized === "orgadv" || normalized.includes("adviser") || normalized.includes("advisor") ||
    label.includes("organization adviser") || label.includes("organization advisor");
}

const emailProposalApprovalChanges = onValueWritten({
  ref: "/approvals/{eventId}",
  region: REGION,
  secrets: [MAIL_USER, MAIL_PASS],
  retry: true,
}, async (trigger) => {
  const before = trigger.data.before.val() || {};
  const after = trigger.data.after.val() || {};
  const oldMembers = before.members || {};
  const newMembers = after.members || {};
  const eventId = trigger.params.eventId;
  const event = (await admin.database().ref(`events/${eventId}`).once("value")).val() || {};
  const organizerUid = String(event.organizerUid || event.organizerId || event.createdBy || "");

  for (const [stageKey, member] of Object.entries(newMembers)) {
    const previous = oldMembers[stageKey] || {};
    const changedAt = Number(member.updatedAt || after.updatedAt || event.updatedAt || Date.now());
    if (organizerUid && isAdviserStage(stageKey, member) &&
        member.status === "ok" && previous.status !== "ok") {
      const eventTitle = String(event.name || event.title || event.eventName || "your event proposal");
      await createNotificationOnce(organizerUid, `${eventId}_adviser_approved_${changedAt}`, {
        eventId,
        type: "adviser_approved",
        title: "Approved by Organization Adviser",
        message: `Your event proposal "${eventTitle}" was approved by the Organization Adviser and has moved to the next approval stage.`,
        read: false,
        createdAt: changedAt,
      });
    }

    if (member.status !== "review" || previous.status === "review" ||
        isAdviserStage(stageKey, member) || Number(member.step || 0) < 2) continue;
    const adminUids = await getRoleUids("admin");
    const eventTitle = String(event.name || event.title || event.eventName || "Untitled event");
    await Promise.all(adminUids.map((uid) => createNotificationOnce(
      uid,
      `${eventId}_admin_review_${stageKey}_${changedAt}`,
      {
        eventId,
        type: "proposal_admin_review",
        title: "Event Proposal Requires Admin Review",
        message: `"${eventTitle}" has advanced to the ${member.label || stageKey} approval stage.`,
        read: false,
        createdAt: changedAt,
      },
    )));
  }
  return null;
});

function eventStatus(event) {
  return String(event?.status || event?.approvalStatus || event?.publicationStatus || "")
    .trim().toLowerCase().replace(/[\s_-]+/g, " ");
}

function eventDateIso(event) {
  const raw = event?.date || event?.dateISO || event?.eventDate || event?.event_date ||
    event?.startDate || event?.startAt || event?.start_date || "";
  if (!raw) return "";
  if (typeof raw === "number") {
    const date = new Date(raw);
    return Number.isNaN(date.getTime()) ? "" : date.toISOString().slice(0, 10);
  }
  const text = String(raw).trim();
  const match = text.match(/^(\d{4}-\d{2}-\d{2})/);
  if (match) return match[1];
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? "" : parsed.toISOString().slice(0, 10);
}

function isApprovedEvent(event) {
  return ["approved", "published", "rescheduled"].includes(eventStatus(event)) ||
    event?.published === true || event?.isPublished === true || event?.isLive === true;
}

function manilaDateOffset(dayOffset) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Manila",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return new Date(Date.UTC(
    Number(values.year),
    Number(values.month) - 1,
    Number(values.day) + dayOffset,
  )).toISOString().slice(0, 10);
}

function activeRegistration(value) {
  if (value === true) return true;
  if (!value || typeof value !== "object") return false;
  const status = String(value.status || value.registrationStatus || "registered")
    .trim().toLowerCase().replace(/[_-]+/g, " ");
  return value.registered !== false && value.isRegistered !== false && !value.cancelledAt &&
    !["cancelled", "canceled", "declined", "inactive", "not registered", "unregistered", "withdrawn"]
      .includes(status);
}

const emailStudentEventReminders = onSchedule({
  schedule: "0 8 * * *",
  timeZone: "Asia/Manila",
  region: REGION,
  secrets: [MAIL_USER, MAIL_PASS],
  timeoutSeconds: 540,
  memory: "512MiB",
  retryCount: 3,
}, async () => {
  const tomorrow = manilaDateOffset(1);
  const [eventsSnapshot, publicEventsSnapshot] = await Promise.all([
    admin.database().ref("events").once("value"),
    admin.database().ref("publicEvents").once("value"),
  ]);
  const events = { ...(eventsSnapshot.val() || {}) };
  Object.entries(publicEventsSnapshot.val() || {}).forEach(([id, event]) => {
    events[id] = { ...(events[id] || {}), ...(event || {}) };
  });
  for (const [eventId, event] of Object.entries(events)) {
    if (!event || !isApprovedEvent(event) || eventDateIso(event) !== tomorrow) continue;
    const registrations = (await admin.database().ref(`eventRegistrations/${eventId}`).once("value")).val() || {};
    const title = String(event.name || event.title || event.eventName || "Event");
    const time = String(event.time || event.timeStart || event.startTime || "See event details");
    const venue = String(event.venue || event.location || event.venueName || "See event details");
    const dateLabel = new Date(`${tomorrow}T12:00:00+08:00`).toLocaleDateString("en-PH", {
      dateStyle: "full",
      timeZone: "Asia/Manila",
    });
    const details = `Date: ${dateLabel}\nTime: ${time}\nVenue: ${venue}\nBring your QR code and present it at attendance check-in.`;
    const activeRecipients = Object.entries(registrations).filter(([, registration]) =>
      activeRegistration(registration),
    );
    for (let index = 0; index < activeRecipients.length; index += 10) {
      await Promise.all(activeRecipients.slice(index, index + 10).map(async ([uid]) => {
        const email = await getUserEmail(uid);
        return sendOnce(`event-reminder:${tomorrow}:${eventId}:${uid}`, {
          to: email,
          subject: `Tomorrow: ${title}`,
          title: `Event reminder: ${title}`,
          message: "This is your one-day reminder for an event you registered for.",
          timestamp: Date.now(),
          details,
        }, "reminderSent");
      }));
    }
  }
});

async function sendStudentAttendanceEmail(eventId, uid, attendance) {
  if (!attendance || typeof attendance !== "object") return null;
  const [email, eventSnapshot] = await Promise.all([
    getUserEmail(uid),
    admin.database().ref(`events/${eventId}`).once("value"),
  ]);
  const event = eventSnapshot.val() ||
    (await admin.database().ref(`publicEvents/${eventId}`).once("value")).val() || {};
  const title = String(event.name || event.title || event.eventName || "your event");
  const checkedInAt = attendance.scannedAt || attendance.checkedInAt || attendance.checkInAt ||
    attendance.timestamp || attendance.at || Date.now();
  return sendOnce(`attendance:${eventId}:${uid}:${checkedInAt}`, {
    to: email,
    subject: `Attendance recorded: ${title}`,
    title: "Your attendance has been recorded",
    message: `Your check-in for "${title}" was recorded successfully.`,
    timestamp: checkedInAt,
  });
}

function registrationEventValue(event, keys) {
  for (const key of keys) {
    const value = event?.[key] ?? event?.schedule?.[key];
    if (value !== undefined && value !== null && String(value).trim()) return value;
  }
  return "";
}

function registrationDateLabel(value) {
  let date;
  if (value instanceof Date) date = value;
  else if (typeof value?.toDate === "function") date = value.toDate();
  else if (typeof value?.seconds === "number") date = new Date(value.seconds * 1000);
  else if (typeof value === "number") date = new Date(value);
  else if (typeof value === "string" && value.trim()) {
    const text = value.trim();
    const dateOnly = text.match(/^(\d{4}-\d{2}-\d{2})$/);
    date = new Date(dateOnly ? `${dateOnly[1]}T12:00:00+08:00` : text);
  }
  if (!date || Number.isNaN(date.getTime())) {
    return String(value || "See event details");
  }
  return date.toLocaleDateString("en-PH", {
    dateStyle: "full",
    timeZone: "Asia/Manila",
  });
}

function registrationTimeLabel(value) {
  let date;
  if (value instanceof Date) date = value;
  else if (typeof value?.toDate === "function") date = value.toDate();
  else if (typeof value?.seconds === "number") date = new Date(value.seconds * 1000);
  else if (typeof value === "number") date = new Date(value);
  else if (typeof value === "string" && /T\d{2}:\d{2}/.test(value)) date = new Date(value);
  if (!date || Number.isNaN(date.getTime())) {
    return String(value || "See event details");
  }
  return date.toLocaleTimeString("en-PH", {
    hour: "numeric",
    minute: "2-digit",
    timeZone: "Asia/Manila",
  });
}

async function sendStudentRegistrationEmail(eventId, uid, registration, triggerId) {
  const [profileSnapshot, eventSnapshot, publicEventSnapshot, firestoreEventSnapshot] =
    await Promise.all([
      admin.database().ref(`users/${uid}`).once("value"),
      admin.database().ref(`events/${eventId}`).once("value"),
      admin.database().ref(`publicEvents/${eventId}`).once("value"),
      admin.firestore().collection("events").doc(eventId).get(),
    ]);

  const profile = profileSnapshot.val() || {};
  const authUser = profile.email && (profile.fullName || profile.name)
    ? null
    : await admin.auth().getUser(uid);
  const email = String(profile.email || authUser?.email || "").trim();
  if (!email) throw new Error(`No email address is available for student ${uid}.`);
  const studentName = String(
    profile.fullName || profile.name || authUser?.displayName || "Student",
  ).trim();
  const event = {
    ...(firestoreEventSnapshot.exists ? firestoreEventSnapshot.data() || {} : {}),
    ...(eventSnapshot.val() || {}),
    ...(publicEventSnapshot.val() || {}),
  };
  if (!Object.keys(event).length) {
    throw new Error(`No event details are available for event ${eventId}.`);
  }

  const title = String(event.eventName || event.title || event.name || "Event");
  const organizerUid = String(event.organizerUid || event.organizerId || event.createdBy || "");
  const organizerValue = event.organizerName || event.eventOrganizer ||
    event.organizer || event.organization || "";
  let organizerName = typeof organizerValue === "object"
    ? String(organizerValue.fullName || organizerValue.name || organizerValue.displayName || "")
    : String(organizerValue);
  if (!organizerName || organizerName === organizerUid) {
    if (organizerUid) {
      const organizerProfile = (await admin.database().ref(`users/${organizerUid}`).once("value")).val() || {};
      organizerName = String(organizerProfile.fullName || organizerProfile.name || "");
    }
  }

  const startDateValue = registrationEventValue(event, [
    "dateStart", "date_start", "date", "dateISO", "eventDate", "event_date",
    "startDate", "start_date", "startAt", "startDateTime",
  ]);
  const endDateValue = registrationEventValue(event, [
    "dateEnd", "date_end", "endDate", "endDateISO", "end_date", "endAt", "endDateTime",
  ]) || startDateValue;
  const timeRange = String(event.time || event.eventTime || "").split(/\s*(?:-|–|—| to )\s*/i);
  const startTimeValue = registrationEventValue(event, [
    "timeStart", "startTime", "start_time", "startAt", "startDateTime",
  ]) || timeRange[0] || "";
  const endTimeValue = registrationEventValue(event, [
    "timeEnd", "endTime", "end_time", "endAt", "endDateTime",
  ]) || timeRange[1] || "";
  const venue = String(
    event.venue || event.location || event.venueName || event.customVenueName ||
    event.building || "See event details",
  );
  const registeredAt = Number(registration?.registeredAt || registration?.at) ||
    String(triggerId || "unknown");
  const details = [
    `Event Title: ${title}`,
    `Event Organizer: ${organizerName || "Event Organizer"}`,
    `Date Start: ${registrationDateLabel(startDateValue)}`,
    `Date End: ${registrationDateLabel(endDateValue)}`,
    `Time Start: ${registrationTimeLabel(startTimeValue)}`,
    `Time End: ${registrationTimeLabel(endTimeValue)}`,
    `Venue: ${venue}`,
  ].join("\n");

  return sendOnce(`event-registration:${eventId}:${uid}:${registeredAt}`, {
    to: email,
    subject: `Registration confirmed: ${title}`,
    title: "Your event registration is confirmed",
    message: `Hi ${studentName},\n\nYou are registered for "${title}". We look forward to seeing you there.`,
    timestamp: registration?.registeredAt || registration?.at || Date.now(),
    details,
  });
}

function isConfirmedEventRegistration(value) {
  if (value === true) return true;
  if (!value || typeof value !== "object") return false;
  const status = String(value.status || value.registrationStatus || "")
    .trim().toLowerCase().replace(/[\s_-]+/g, " ");
  return status === "registered" && value.registered !== false &&
    value.isRegistered !== false && !value.cancelledAt;
}

const emailStudentEventRegistration = onValueWritten({
  ref: "/userRegistrations/{uid}/{eventId}",
  region: REGION,
  secrets: [MAIL_USER, MAIL_PASS],
  retry: true,
}, async (trigger) => {
  const before = trigger.data.before.val();
  const after = trigger.data.after.val();
  if (!isConfirmedEventRegistration(after) || isConfirmedEventRegistration(before)) return null;

  try {
    return await sendStudentRegistrationEmail(
      trigger.params.eventId,
      trigger.params.uid,
      after,
      trigger.id,
    );
  } catch (error) {
    console.error("[Email] Student event registration confirmation failed:", {
      eventId: trigger.params.eventId,
      uid: trigger.params.uid,
      code: error?.code || "unknown",
      message: error?.message || String(error),
    });
    throw error;
  }
});

const emailStudentAttendance = onValueCreated({
  ref: "/attendance/{eventId}/{uid}",
  region: REGION,
  secrets: [MAIL_USER, MAIL_PASS],
  retry: true,
}, async (trigger) => sendStudentAttendanceEmail(
  trigger.params.eventId,
  trigger.params.uid,
  trigger.data.val(),
));

const emailStudentEventAttendance = onValueCreated({
  ref: "/eventAttendance/{eventId}/{uid}",
  region: REGION,
  secrets: [MAIL_USER, MAIL_PASS],
  retry: true,
}, async (trigger) => sendStudentAttendanceEmail(
  trigger.params.eventId,
  trigger.params.uid,
  trigger.data.val(),
));

function scheduleChanged(before, after) {
  const keys = [
    "name", "title", "eventName", "date", "dateISO", "eventDate", "event_date", "startAt",
    "endAt", "time", "timeStart", "timeEnd", "startTime", "endTime", "venue", "location", "venueName",
  ];
  return keys.some((key) => JSON.stringify(before?.[key] ?? null) !== JSON.stringify(after?.[key] ?? null));
}

async function createTeacherEventNotifications(eventId, before, after) {
  const deleted = !after && Boolean(before);
  const current = after || before;
  if (!current) return null;
  const status = eventStatus(after);
  const wasPublished = Boolean(before && isApprovedEvent(before));
  const removed = wasPublished &&
    (deleted || ["cancelled", "canceled", "unpublished", "unpublish"].includes(status));
  const announcement = !before || (!wasPublished && isApprovedEvent(after));
  if (!announcement && !removed && (!wasPublished || !scheduleChanged(before, after))) return null;
  const teacherUids = await getRoleUids("teacher");
  const title = String(current.name || current.title || current.eventName || "Event");
  const date = eventDateIso(current) || "See event details";
  const time = String(current.time || current.timeStart || current.startTime || "See event details");
  const venue = String(current.venue || current.location || current.venueName || "See event details");
  const type = removed ? "event_cancelled" : announcement ? "event_announcement" : "event_schedule_update";
  const suffix = crypto.createHash("sha256")
    .update(JSON.stringify([eventId, type, title, date, time, venue]))
    .digest("hex")
    .slice(0, 24);
  await Promise.all(teacherUids.map((uid) => createNotificationOnce(
    uid,
    `teacher_event_${eventId}_${suffix}`,
    {
      eventId,
      type,
      title: removed
        ? `Event Update: ${title} was ${deleted ? "removed" : status}`
        : announcement ? `New Event Announcement: ${title}` : `Event Schedule Updated: ${title}`,
      message: removed
        ? `"${title}" is no longer scheduled.`
        : `${date} · ${time} · ${venue}`,
      read: false,
      createdAt: Date.now(),
    },
  )));
  return null;
}

const notifyTeachersOfEventAnnouncements = onValueWritten({
  ref: "/events/{eventId}",
  region: REGION,
  retry: true,
}, async (trigger) => createTeacherEventNotifications(
  trigger.params.eventId,
  trigger.data.before.val() || null,
  trigger.data.after.val() || null,
));

const notifyTeachersOfFirestoreEventAnnouncements = onDocumentWritten({
  document: "events/{eventId}",
  region: REGION,
}, async (trigger) => createTeacherEventNotifications(
  trigger.params.eventId,
  trigger.data.before.exists ? trigger.data.before.data() || null : null,
  trigger.data.after.exists ? trigger.data.after.data() || null : null,
));

async function emailAdmins(key, email) {
  const uids = await getRoleUids("admin");
  await Promise.all(uids.map(async (uid) => sendOnce(`${key}:${uid}`, {
    ...email,
    to: await getUserEmail(uid),
  })));
}

function registrationNeedsAdminAction(value) {
  const status = String(value?.status || value?.registrationStatus || "")
    .trim().toLowerCase().replace(/[\s_-]+/g, " ");
  return ["pending", "submitted", "review", "requires review", "pending approval"].includes(status);
}

const emailAdminsOfPendingUserRegistrations = onValueCreated({
  ref: "/userRegistrations/{uid}/{eventId}",
  region: REGION,
  secrets: [MAIL_USER, MAIL_PASS],
  retry: true,
}, async (trigger) => {
  const registration = trigger.data.val();
  if (!registrationNeedsAdminAction(registration)) return null;
  const uid = trigger.params.uid;
  const user = (await admin.database().ref(`users/${uid}`).once("value")).val() || {};
  return emailAdmins(`user-registration:${uid}:${trigger.params.eventId}`, {
    subject: "User Registration Requires Review",
    title: "User Registration Requires Review",
    message: `${user.fullName || user.name || user.email || uid} submitted a registration requiring Admin action.`,
    timestamp: registration.createdAt || registration.at || Date.now(),
  });
});

function correctionUid(request) {
  return String(request?.requesterUid || request?.uid || request?.createdBy || "");
}

async function emailAdminsOfCorrection(requestId, request) {
  const uid = correctionUid(request);
  const profile = uid ? (await admin.database().ref(`users/${uid}`).once("value")).val() || {} : {};
  const field = String(request.fieldLabel || request.field || "profile information");
  const name = String(request.requesterName || profile.fullName || profile.name || profile.email || uid || "A user");
  return emailAdmins(`correction-request:${requestId}:created`, {
    subject: "Profile Correction Requires Admin Review",
    title: "Profile Correction Requires Admin Review",
    message: `${name} submitted a correction request for ${field}.`,
    timestamp: request.createdAt || Date.now(),
    details: request.reason || request.message || "",
  });
}

async function emailCorrectionRequester(requestId, before, after, updateTimestamp) {
  const uid = correctionUid(after);
  const oldStatus = String(before?.status || "").trim().toLowerCase();
  const status = String(after?.status || "").trim().toLowerCase();
  const previousNote = String(before?.adminNote || before?.reviewNote || before?.remarks || before?.note || "");
  const note = String(after.adminNote || after.reviewNote || after.remarks || after.note || "");
  const statusChanged = Boolean(status && status !== oldStatus);
  if (!uid || (!statusChanged && note === previousNote)) return null;
  const field = String(after.fieldLabel || after.field || "profile information");
  const updateLabel = statusChanged ? status : "updated";
  return sendOnce(`correction-request:${requestId}:${updateLabel}:${updateTimestamp}`, {
    to: await getUserEmail(uid),
    subject: `Correction Request ${updateLabel}`,
    title: `Your correction request was ${updateLabel}`,
    message: statusChanged
      ? `Your request to update ${field} is now ${status}.${note ? ` Reviewer remarks: ${note}` : ""}`
      : `There is an update to your request to update ${field}.${note ? ` Reviewer remarks: ${note}` : ""}`,
    timestamp: updateTimestamp || after.updatedAt || Date.now(),
  });
}

const emailRtdbCorrectionRequestChanges = onValueWritten({
  ref: "/correctionRequests/{requestId}",
  region: REGION,
  secrets: [MAIL_USER, MAIL_PASS],
  retry: true,
}, async (trigger) => {
  const before = trigger.data.before.val() || null;
  const after = trigger.data.after.val() || null;
  if (!after) return null;
  if (!before) return emailAdminsOfCorrection(trigger.params.requestId, after);
  return emailCorrectionRequester(
    trigger.params.requestId,
    before,
    after,
    after.updatedAt || after.createdAt || trigger.id,
  );
});

const emailFirestoreCorrectionRequestChanges = onDocumentWritten({
  document: "correctionRequests/{requestId}",
  region: REGION,
  secrets: [MAIL_USER, MAIL_PASS],
  retry: true,
}, async (trigger) => {
  const before = trigger.data.before.exists ? trigger.data.before.data() || null : null;
  const after = trigger.data.after.exists ? trigger.data.after.data() || null : null;
  if (!after) return null;
  if (!before) return emailAdminsOfCorrection(trigger.params.requestId, after);
  return emailCorrectionRequester(
    trigger.params.requestId,
    before,
    after,
    trigger.data.after.updateTime?.toMillis?.() || after.updatedAt || Date.now(),
  );
});

module.exports = {
  emailRtdbNotifications,
  emailFirestoreNotifications,
  emailProposalApprovalChanges,
  emailStudentEventReminders,
  emailStudentEventRegistration,
  emailStudentAttendance,
  emailStudentEventAttendance,
  notifyTeachersOfEventAnnouncements,
  notifyTeachersOfFirestoreEventAnnouncements,
  emailAdminsOfPendingUserRegistrations,
  emailRtdbCorrectionRequestChanges,
  emailFirestoreCorrectionRequestChanges,
};
