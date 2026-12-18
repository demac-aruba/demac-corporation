const { UNCERTAIN_DELIVERY, reconnectDispatchRef, dispatchEnabled, suppressionReason,
  appointmentSuppression, discardedByDispatch, discardClaim } = require('./whatsappReconnectDispatch');
const { currentBundlePart, bundleAcknowledgement, bundleFailure, dependencyReady } = require('./whatsappReferenceBundle');
const crypto = require("node:crypto");
const { FieldValue, Timestamp, getFirestore } = require("firebase-admin/firestore");
const { getStorage } = require("firebase-admin/storage");
const logger = require("firebase-functions/logger");
const { defineSecret } = require("firebase-functions/params");
const { onDocumentCreated } = require("firebase-functions/v2/firestore");
const { onRequest } = require("firebase-functions/v2/https");

const db = getFirestore();
const storage = getStorage();
const wacliBridgeToken = defineSecret("WACLI_BRIDGE_TOKEN");


const MAX_RECENT_MESSAGES = 120;
const MAX_MEDIA_BYTES = 25 * 1024 * 1024;
const MAX_AVATAR_BYTES = 5 * 1024 * 1024;

// Use the existing Admin Storage client's public ADC project discovery. Gen 2
// deployments made through gcloud need not define either project environment
// variable. Cache successful discovery; a failed/slow lookup can recover later.
let referenceProjectPromise;
function referenceMediaProjectId() {
  if (!referenceProjectPromise) {
    let timer;
    referenceProjectPromise = Promise.race([
      Promise.resolve().then(() => storage.bucket().storage.getProjectId()),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Project discovery timed out.')), 1500); }),
    ]).then(projectId => {
      if (typeof projectId !== 'string' || !/^[a-z][a-z0-9-]{4,61}[a-z0-9]$/.test(projectId)) {
        throw new Error('Invalid reference project identity.');
      }
      return projectId;
    }).catch(error => {
      referenceProjectPromise = null;
      throw error;
    }).finally(() => clearTimeout(timer));
  }
  return referenceProjectPromise;
}
let lastReferenceProjectErrorAt = 0;
let lastMonitorPollLog = { ok: 0, error: 0 };
function observeOutboundPoll(ok) {
  // Logs only: observability never waits on a database/network or changes delivery.
  const key = ok ? 'ok' : 'error';
  const at = Date.now();
  if (at - lastMonitorPollLog[key] < 30000) return;
  lastMonitorPollLog[key] = at;
  try { logger.info('WhatsApp outbound transport observation.', { monitorSignal: 'wacli-poll-v1', outcome: key }); }
  catch { /* Logging must never turn an otherwise successful claim into a failure. */ }
}

function safeDocumentId(value) {
  return String(value || "unknown")
    .replaceAll("/", "_")
    .replaceAll("#", "_")
    .slice(0, 1200);
}

function safeStorageSegment(value) {
  return String(value || "unknown")
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .slice(0, 180) || "unknown";
}

function digitsOnly(value) {
  return String(value ?? "").replace(/\D/g, "");
}

function phoneFromChat(chat) {
  const raw = String(chat || "");
  if (!raw.endsWith("@s.whatsapp.net")) return digitsOnly(raw.split("@")[0]);
  return digitsOnly(raw.slice(0, raw.indexOf("@")));
}

function normalizeTimestamp(value) {
  const parsed = Date.parse(String(value || ""));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : new Date().toISOString();
}

function timestampMillis(value) {
  if (!value) return 0;
  if (typeof value?.toMillis === "function") return value.toMillis();
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : 0;
}

function safeSecretEqual(left, right) {
  const first = Buffer.from(String(left || ""));
  const second = Buffer.from(String(right || ""));
  return first.length === second.length && first.length > 0 && crypto.timingSafeEqual(first, second);
}

function authorizedBridgeRequest(request) {
  const header = String(request.get("authorization") || "");
  if (!header.startsWith("Bearer ")) return false;
  return safeSecretEqual(header.slice(7).trim(), String(wacliBridgeToken.value() || "").trim());
}

function conversationIngressState({ current = {}, exists = false, inbound = false } = {}) {
  const owner = current?.owner || null;
  const ownerUserId = current?.ownerUserId || null;
  const lockedBy = current?.lockedBy || null;
  const lockedByUserId = current?.lockedByUserId || null;
  const explicitDisposition = String(current?.aiDisposition || "").trim();
  const humanOwned = Boolean(owner || ownerUserId || lockedBy || lockedByUserId) || explicitDisposition === "human_active";
  const queue = exists && String(current?.queue || "").trim() ? current.queue : "general";
  const aiDisposition = humanOwned
    ? "human_active"
    : explicitDisposition || (inbound ? "ai_active" : "human_active");
  const status = inbound
    ? (current?.status && !["resolved", "closed"].includes(current.status) ? current.status : (humanOwned ? "assigned" : "new"))
    : (current?.status || "waiting_customer");

  return {
    queue,
    status,
    owner,
    ownerUserId,
    routeReason: current?.routeReason || null,
    aiDisposition,
    lockedBy,
    lockedByUserId,
  };
}

function normalizeMedia(payload) {
  const media = payload?.Media;
  if (!media || typeof media !== "object") return null;
  const mediaType = String(media.Type ?? media.type ?? media.kind ?? "").trim().toLowerCase();
  if (!mediaType) return null;
  const mediaSize = Number(media.FileLength ?? media.fileLength ?? media.file_length ?? media.size ?? 0);
  return {
    mediaType,
    mediaCaption: String(media.Caption ?? media.caption ?? "").trim() || null,
    mediaFileName: String(media.Filename ?? media.filename ?? media.fileName ?? "").trim() || null,
    mediaMimeType: String(media.MimeType ?? media.mimeType ?? media.mime_type ?? "").trim() || null,
    mediaSize: Number.isFinite(mediaSize) && mediaSize > 0 ? mediaSize : null,
    mediaUrl: media.mediaUrl ?? media.url ?? null,
  };
}

function normalizeProfilePicture(payload) {
  const value = payload?.ProfilePicture;
  if (!value || typeof value !== "object") return null;
  const sourceUrl = String(value.sourceUrl || value.url || "").trim();
  if (!/^https:\/\//i.test(sourceUrl)) return null;
  return {
    sourceUrl,
    updatedAt: normalizeTimestamp(value.updatedAt),
  };
}

function mediaPreview(media) {
  const type = String(media?.mediaType || "media").toLowerCase();
  const label = type === "image" ? "Photo"
    : type === "sticker" ? "Sticker"
      : type === "audio" || type === "voice" ? "Audio"
        : type === "video" || type === "gif" ? "Video"
          : type === "document" ? "Document"
            : "Media";
  return `[${label}]`;
}

function extensionFromMedia(media) {
  const name = String(media?.mediaFileName || "");
  const match = name.match(/(\.[A-Za-z0-9]{1,8})$/);
  if (match) return match[1].toLowerCase();
  const mime = String(media?.mediaMimeType || "").toLowerCase();
  if (mime.includes("jpeg")) return ".jpg";
  if (mime.includes("png")) return ".png";
  if (mime.includes("webp")) return ".webp";
  if (mime.includes("gif")) return ".gif";
  if (mime.includes("ogg")) return ".ogg";
  if (mime.includes("mpeg")) return ".mp3";
  if (mime.includes("mp4")) return ".mp4";
  if (mime.includes("webm")) return ".webm";
  if (mime.includes("pdf")) return ".pdf";
  return "";
}

async function fetchAndStoreProfilePicture({ chat, profilePicture }) {
  if (!chat || !profilePicture?.sourceUrl) return null;
  const conversationRef = db.collection("communicationConversations").doc(safeDocumentId(chat));
  const currentSnapshot = await conversationRef.get();
  const current = currentSnapshot.exists ? currentSnapshot.data() : {};
  if (current?.profilePictureSourceUrl === profilePicture.sourceUrl && current?.profilePictureUrl) {
    return {
      profilePictureUrl: current.profilePictureUrl,
      profilePictureSourceUrl: current.profilePictureSourceUrl,
      profilePictureUpdatedAt: current.profilePictureUpdatedAt || profilePicture.updatedAt,
    };
  }

  const response = await fetch(profilePicture.sourceUrl, {
    signal: AbortSignal.timeout(15000),
    redirect: "follow",
  });
  if (!response.ok) throw new Error(`WhatsApp profile picture returned HTTP ${response.status}`);
  const lengthHeader = Number(response.headers.get("content-length") || 0);
  if (lengthHeader > MAX_AVATAR_BYTES) throw new Error("WhatsApp profile picture exceeds the configured maximum size.");
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!bytes.length) throw new Error("WhatsApp profile picture was empty.");
  if (bytes.length > MAX_AVATAR_BYTES) throw new Error("WhatsApp profile picture exceeds the configured maximum size.");

  const bucket = storage.bucket();
  const storagePath = `communication-avatars/wacli/${safeStorageSegment(chat)}`;
  const downloadToken = crypto.randomUUID();
  const contentType = response.headers.get("content-type") || "image/jpeg";
  await bucket.file(storagePath).save(bytes, {
    resumable: false,
    metadata: {
      contentType,
      cacheControl: "private, max-age=86400",
      metadata: { firebaseStorageDownloadTokens: downloadToken },
    },
  });
  const profilePictureUrl = `https://firebasestorage.googleapis.com/v0/b/${encodeURIComponent(bucket.name)}/o/${encodeURIComponent(storagePath)}?alt=media&token=${encodeURIComponent(downloadToken)}`;
  return {
    profilePictureUrl,
    profilePictureSourceUrl: profilePicture.sourceUrl,
    profilePictureUpdatedAt: profilePicture.updatedAt,
  };
}

function normalizeRecentMessage(message) {
  return {
    id: String(message.id || `msg-${Date.now()}`),
    at: normalizeTimestamp(message.at),
    author: String(message.author || "WhatsApp"),
    role: message.role || "customer",
    text: String(message.text || ""),
    channel: "whatsapp",
    status: message.status || null,
    provider: "wacli",
    mediaType: message.mediaType || null,
    mediaCaption: message.mediaCaption || null,
    mediaFileName: message.mediaFileName || null,
    mediaMimeType: message.mediaMimeType || null,
    mediaSize: Number(message.mediaSize || 0) || null,
    mediaUrl: message.mediaUrl || null,
    reactionToId: message.reactionToId || null,
    reactionEmoji: message.reactionEmoji || null,
  };
}

function mergeRecentMessages(existing, incoming) {
  const byId = new Map();
  for (const message of Array.isArray(existing) ? existing : []) {
    if (message?.id) byId.set(String(message.id), message);
  }
  const normalized = normalizeRecentMessage(incoming);
  byId.set(normalized.id, { ...(byId.get(normalized.id) || {}), ...normalized });
  return [...byId.values()]
    .sort((left, right) => Date.parse(left.at || 0) - Date.parse(right.at || 0))
    .slice(-MAX_RECENT_MESSAGES);
}

async function appendConversationMessage({ chat, phone, chatName, message, inbound, profilePicture }) {
  const conversationId = safeDocumentId(chat || phone);
  const ref = db.collection("communicationConversations").doc(conversationId);

  await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    const current = snapshot.exists ? snapshot.data() : {};
    const recentMessages = mergeRecentMessages(current?.recentMessages, message);
    const ingress = conversationIngressState({ current, exists: snapshot.exists, inbound });
    const lastMessageText = String(message.text || message.mediaCaption || message.reactionEmoji || (message.mediaType ? mediaPreview(message) : ""));

    transaction.set(ref, {
      channel: "whatsapp",
      provider: "wacli",
      externalChatId: chat || null,
      chatJid: chat || null,
      phone: phone || current?.phone || null,
      customer: chatName || current?.customer || phone || "WhatsApp contact",
      customerId: current?.customerId || null,
      property: current?.property || null,
      equipment: current?.equipment || null,
      language: current?.language || "unknown",
      queue: ingress.queue,
      status: ingress.status,
      owner: ingress.owner,
      ownerUserId: ingress.ownerUserId,
      routeReason: ingress.routeReason,
      aiDisposition: ingress.aiDisposition,
      lockedBy: ingress.lockedBy,
      lockedByUserId: ingress.lockedByUserId,
      unread: inbound ? FieldValue.increment(1) : Number(current?.unread || 0),
      lastMessageText,
      lastActivityAt: FieldValue.serverTimestamp(),
      customerTyping: false,
      recentMessages,
      ...(profilePicture || {}),
      createdAt: current?.createdAt || FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
  });

  return conversationId;
}

async function updateReceipt(payload) {
  const messageIds = Array.isArray(payload.MessageIDs) ? payload.MessageIDs.filter(Boolean) : [];
  if (!messageIds.length) return;
  const status = String(payload.Type || "delivered");
  const chat = String(payload.Chat || "");
  const conversationRef = chat ? db.collection("communicationConversations").doc(safeDocumentId(chat)) : null;

  for (const messageId of messageIds) {
    const messageRef = db.collection("whatsappMessages").doc(safeDocumentId(messageId));
    await messageRef.set({
      messageId,
      provider: "wacli",
      status,
      lastStatusAt: FieldValue.serverTimestamp(),
    }, { merge: true });

    const statusRef = db.collection("whatsappMessageStatuses").doc(
      safeDocumentId(`${messageId}-${status}-${payload.Timestamp || Date.now()}`),
    );
    await statusRef.set({
      provider: "wacli",
      messageId,
      chat: chat || null,
      status,
      whatsappTimestamp: payload.Timestamp || null,
      raw: payload,
      receivedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
  }

  if (conversationRef) {
    await db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(conversationRef);
      if (!snapshot.exists) return;
      const current = snapshot.data() || {};
      const recentMessages = (Array.isArray(current.recentMessages) ? current.recentMessages : []).map((message) => (
        messageIds.includes(String(message?.id)) ? { ...message, status } : message
      ));
      transaction.set(conversationRef, {
        recentMessages,
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true });
    });
  }
}

async function updateChatPresence(payload) {
  const chat = String(payload.Chat || "");
  if (!chat) return;
  await db.collection("communicationConversations").doc(safeDocumentId(chat)).set({
    customerTyping: payload.State === "composing",
    typingMedia: payload.Media || null,
    lastPresenceAt: FieldValue.serverTimestamp(),
  }, { merge: true });
}

exports.wacliWebhook = onRequest(
  {
    region: "us-central1",
    memory: "256MiB",
    timeoutSeconds: 120,
    secrets: [wacliBridgeToken],
  },
  async (request, response) => {
    if (request.method !== "POST") {
      response.set("Allow", "POST");
      response.status(405).send("Method not allowed");
      return;
    }
    if (!authorizedBridgeRequest(request)) {
      logger.warn("Rejected DEMAC bridge webhook with invalid bearer token.");
      response.status(401).json({ error: "Unauthorized" });
      return;
    }

    const payload = request.body ?? {};
    const eventType = String(payload.EventType || "message");
    const eventRef = db.collection("whatsappWebhookEvents").doc();

    try {
      if (eventType === "receipt") {
        await updateReceipt(payload);
      } else if (eventType === "chat_presence") {
        await updateChatPresence(payload);
      } else {
        const chat = String(payload.Chat || "");
        const messageId = String(payload.ID || `${eventRef.id}-${Date.now()}`);
        const inbound = payload.FromMe === false;
        const chatName = String(payload.ChatName || payload.SenderName || "").trim();
        const resolvedPhone = digitsOnly(payload?.ResolvedPhone || payload?.Identity?.ResolvedPhone || "");
        const phone = resolvedPhone || phoneFromChat(chat);
        const media = normalizeMedia(payload);

        let profilePicture = null;
        const profilePictureMeta = normalizeProfilePicture(payload);
        if (profilePictureMeta) {
          try {
            profilePicture = await fetchAndStoreProfilePicture({ chat, profilePicture: profilePictureMeta });
          } catch (error) {
            logger.warn("Could not persist WhatsApp profile picture; message processing continues.", {
              chat,
              errorMessage: error?.message || String(error),
            });
          }
        }

        const text = String(payload.Text || payload.Caption || media?.mediaCaption || (media ? mediaPreview(media) : ""));
        const reactionEmoji = String(payload.ReactionEmoji || "").trim() || null;
        const reactionToId = String(payload.ReactionToID || "").trim() || null;

        await db.collection("whatsappMessages").doc(safeDocumentId(messageId)).set({
          provider: "wacli",
          channel: "whatsapp",
          messageId,
          chat,
          chatName: chatName || null,
          phone: phone || null,
          senderJid: payload.SenderJID || null,
          senderName: payload.SenderName || null,
          direction: inbound ? "inbound" : "outbound",
          type: reactionEmoji ? "reaction" : (media?.mediaType || "text"),
          text,
          reactionEmoji,
          reactionToId,
          mediaType: media?.mediaType || null,
          mediaCaption: media?.mediaCaption || null,
          mediaFileName: media?.mediaFileName || null,
          mediaMimeType: media?.mediaMimeType || null,
          mediaSize: media?.mediaSize || null,
          mediaUrl: media?.mediaUrl || null,
          whatsappTimestamp: payload.Timestamp || null,
          status: inbound ? "received" : "sent",
          raw: payload,
          webhookEventId: eventRef.id,
          receivedAt: FieldValue.serverTimestamp(),
        }, { merge: true });

        await appendConversationMessage({
          chat,
          phone,
          chatName,
          inbound,
          profilePicture,
          message: {
            id: messageId,
            at: payload.Timestamp,
            author: inbound ? (chatName || phone || "Customer") : "DEMAC",
            role: inbound ? "customer" : "operator",
            text,
            status: inbound ? "received" : "sent",
            mediaType: media?.mediaType || null,
            mediaCaption: media?.mediaCaption || null,
            mediaFileName: media?.mediaFileName || null,
            mediaMimeType: media?.mediaMimeType || null,
            mediaSize: media?.mediaSize || null,
            mediaUrl: media?.mediaUrl || null,
            reactionEmoji,
            reactionToId,
          },
        });
      }

      await eventRef.set({
        source: "wacli",
        eventType,
        processed: true,
        auth: "bridge-bearer-v1",
        receivedAt: FieldValue.serverTimestamp(),
      });
      response.status(200).json({ ok: true });
    } catch (error) {
      logger.error("Could not process wacli webhook event.", error);
      await eventRef.set({
        source: "wacli",
        eventType,
        processed: false,
        errorMessage: error?.message || "Unknown wacli webhook error",
        receivedAt: FieldValue.serverTimestamp(),
      }).catch(() => {});
      response.status(500).send("Webhook processing failed");
    }
  },
);

function requestRawBody(request) {
  if (Buffer.isBuffer(request.rawBody)) return request.rawBody;
  if (Buffer.isBuffer(request.body)) return request.body;
  return Buffer.alloc(0);
}

function httpError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function outboundMediaKind(media) {
  return String(media?.kind || media?.type || "text").trim().toLowerCase() || "text";
}

function outboundPreview(text, media) {
  if (String(text || "").trim()) return String(text);
  const kind = outboundMediaKind(media);
  return mediaPreview({ mediaType: kind });
}

exports.wacliMediaIngest = onRequest(
  {
    region: "us-central1",
    memory: "512MiB",
    timeoutSeconds: 120,
    secrets: [wacliBridgeToken],
  },
  async (request, response) => {
    if (request.method !== "POST") {
      response.set("Allow", "POST");
      response.status(405).send("Method not allowed");
      return;
    }
    if (!authorizedBridgeRequest(request)) {
      response.status(401).json({ error: "Unauthorized" });
      return;
    }

    try {
      const chat = String(request.query.chat || "").trim();
      const messageId = String(request.query.messageId || "").trim();
      const fileName = String(request.query.fileName || "").trim();
      const mediaType = String(request.query.mediaType || "").trim().toLowerCase();
      if (!chat || !messageId) throw httpError(400, "chat and messageId are required.");
      if (chat.length > 220 || messageId.length > 240 || fileName.length > 240) throw httpError(400, "Media metadata is too long.");

      const bytes = requestRawBody(request);
      if (!bytes.length) throw httpError(400, "Media body is empty.");
      if (bytes.length > MAX_MEDIA_BYTES) throw httpError(413, "WhatsApp media exceeds the configured maximum size.");

      const contentType = String(request.get("content-type") || "application/octet-stream").split(";")[0].trim() || "application/octet-stream";
      const extension = extensionFromMedia({ mediaFileName: fileName, mediaMimeType: contentType });
      const bucket = storage.bucket();
      const storagePath = `communication-media/wacli/${safeStorageSegment(chat)}/${safeStorageSegment(messageId)}${extension}`;
      const downloadToken = crypto.randomUUID();
      await bucket.file(storagePath).save(bytes, {
        resumable: false,
        metadata: {
          contentType,
          cacheControl: "private, max-age=3600",
          metadata: { firebaseStorageDownloadTokens: downloadToken },
        },
      });
      const mediaUrl = `https://firebasestorage.googleapis.com/v0/b/${encodeURIComponent(bucket.name)}/o/${encodeURIComponent(storagePath)}?alt=media&token=${encodeURIComponent(downloadToken)}`;
      response.status(200).json({
        ok: true,
        mediaUrl,
        mediaType: mediaType || null,
        mediaMimeType: contentType,
        mediaSize: bytes.length,
      });
    } catch (error) {
      logger.error("Could not ingest wacli media.", error);
      response.status(error?.statusCode || 500).json({ error: error?.message || "Media ingest failed" });
    }
  },
);

function outboundLockRef(record) {
  const to = String(record.to || record.phone || record.recipient || '').trim();
  return db.collection('whatsappOutboundDispatchLocks').doc(crypto.createHash('sha256').update(to).digest('hex'));
}

async function authorizeOutboundSend({ bridgeId, queueId, claimToken, dispatchGeneration, dispatchProtocol }) {
  if (dispatchProtocol !== 1 || typeof queueId !== 'string' || !queueId || queueId.includes('/')
    || typeof claimToken !== 'string' || !claimToken) throw httpError(400, 'Valid dispatch claim required.');
  const ref = db.collection('whatsappOutboundQueue').doc(queueId);
  return db.runTransaction(async tx => {
    const [gate, snap] = await tx.getAll(reconnectDispatchRef(db), ref);
    const policy = gate.data();
    const row = snap.data();
    if (!dispatchEnabled(policy, dispatchProtocol) || (policy?.generation ?? null) !== dispatchGeneration
      || !row || row.provider !== 'wacli' || row.status !== 'processing' || row.claimToken !== claimToken
      || row.claimedBy !== bridgeId || row.dispatchProtocol !== 1 || row.dispatchGeneration !== dispatchGeneration
      || row.sendAuthorizedClaimToken || timestampMillis(row.leaseUntil) <= Date.now()
      || suppressionReason(snap, policy)) return false;
    const cause = await appointmentSuppression(tx, db, row);
    if (cause) {
      const lockRef = outboundLockRef(row);
      discardClaim(tx, snap, lockRef, await tx.get(lockRef), cause, FieldValue.serverTimestamp());
      return false;
    }
    // Non-repeatable permit: a lost success response sacrifices the one send
    // rather than risking a second provider submission after a crash.
    tx.set(ref, { sendAuthorizedClaimToken: claimToken, sendAuthorizedAt: FieldValue.serverTimestamp() }, { merge: true });
    return true;
  });
}

async function claimOutboundCommand(bridgeId, dispatchProtocol) {
  const now = Date.now();
  let projectForPoll;
  const resolveReferenceProject = () => projectForPoll ||= referenceMediaProjectId().catch(() => {
    if (Date.now() - lastReferenceProjectErrorAt >= 60000) {
      logger.error('Private reference delivery deferred: project discovery unavailable.', { code: 'REFERENCE_PROJECT_UNAVAILABLE' });
      lastReferenceProjectErrorAt = Date.now();
    }
    return null;
  });
  const query = db.collection("whatsappOutboundQueue")
    .where("status", "in", ["queued", "processing"]).limit(50);
  let cursor = null;
  let policy;
  let suppressed = 0;
  const discarded = Symbol('discarded');
  // A page can contain only jobs waiting for a predecessor in a later page.
  // Scan past blocked pages so ordering dependencies cannot starve their own root.
  while (true) {
    const snapshot = await (cursor ? query.startAfter(cursor) : query).get();
    if (!snapshot.docs.length) return null;
    if (!cursor) {
      policy = (await reconnectDispatchRef(db).get()).data();
      if (!dispatchEnabled(policy, dispatchProtocol)) return null;
    }
    const candidates = snapshot.docs
      .filter((doc) => String(doc.data()?.provider || "") === "wacli")
      .filter((doc) => {
        const data = doc.data() || {};
        return data.status === "queued" || timestampMillis(data.leaseUntil) <= now || suppressionReason(doc, policy, now);
      })
      .sort((left, right) => {
        const delta = timestampMillis(left.data()?.createdAt) - timestampMillis(right.data()?.createdAt);
        return delta || left.id.localeCompare(right.id);
      });

    for (const candidate of candidates) {
      const command = await db.runTransaction(async (transaction) => {
        const [gate, currentSnapshot] = await transaction.getAll(reconnectDispatchRef(db), candidate.ref);
        const currentPolicy = gate.data();
        if (!dispatchEnabled(currentPolicy, dispatchProtocol)) return null;
        if (!currentSnapshot.exists) return null;
        const current = currentSnapshot.data() || {};
        if (current.provider !== "wacli") return null;
        if (!["queued", "processing"].includes(current.status || "queued")) return null;
        const dispatchRef = outboundLockRef(current);
        const suppressedByControl = suppressionReason(currentSnapshot, currentPolicy);
        if (!suppressedByControl && current.status === "processing" && timestampMillis(current.leaseUntil) > Date.now()) return null;
        const cause = suppressedByControl || await appointmentSuppression(transaction, db, current);
        if (cause) {
          const lock = await transaction.get(dispatchRef);
          discardClaim(transaction, currentSnapshot, dispatchRef, lock, cause, FieldValue.serverTimestamp());
          return discarded;
        }
        if (Date.parse(current.retryAfterIso || '') > Date.now()) return null;
        if (!await dependencyReady({ transaction, db, record: current })) return null;
        const to = String(current.to || current.phone || current.recipient || "").trim();
        const dispatch = await transaction.get(dispatchRef);
        if (dispatch.exists && dispatch.data().activeQueueId && dispatch.data().activeQueueId !== candidate.id) {
          const ownerId = String(dispatch.data().activeQueueId);
          if (ownerId.includes('/')) return null;
          const owner = await transaction.get(db.collection('whatsappOutboundQueue').doc(ownerId));
          if (owner.exists && ['queued', 'processing'].includes(owner.data().status)) return null;
          // Completed, failed or removed records cannot hold a recipient forever.
        }
        let part;
        try {
          part = currentBundlePart(current);
          if (part?.media && !/^booking-references\/[^/]+\/[A-Za-z0-9_-]{8,100}$/.test(part.media.storagePath || '')) {
            throw new Error('Invalid booking reference media path.');
          }
        } catch {
          // Quarantine only the invalid command. Never fail every Van's poll.
          transaction.set(candidate.ref, { status: 'failed', errorMessage: 'Invalid booking reference command.',
            failedAt: FieldValue.serverTimestamp(), claimToken: null, leaseUntil: null }, { merge: true });
          if (dispatch.data()?.activeQueueId === candidate.id) transaction.set(dispatchRef, { activeQueueId: null }, { merge: true });
          return null;
        }
        const text = String(part ? part.text || '' : current.text || '');
        let media = part?.media || (current.media && typeof current.media === 'object' ? current.media : null);
        const claimToken = crypto.randomUUID();
        if (part && media?.storagePath) {
          if (!/^booking-references\/[^/]+\/[A-Za-z0-9_-]{8,100}$/.test(media.storagePath)) throw new Error('Invalid booking reference media path.');
          const projectId = await resolveReferenceProject();
          // Leave the part and its recipient ordering untouched, but allow
          // unrelated customers/Vans to progress during metadata outages.
          if (!projectId) return null;
          media = { kind: media.kind, fileName: media.fileName, mimeType: media.mimeType,
            url: `https://us-central1-${projectId}.cloudfunctions.net/wacliBookingReferenceMedia?queueId=${encodeURIComponent(candidate.id)}&claimToken=${encodeURIComponent(claimToken)}` };
        }
        transaction.set(dispatchRef, { activeQueueId: candidate.id, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
        // Media may require download, voice conversion, send and a durable ACK.
        const leaseUntil = Timestamp.fromMillis(Date.now() + (part ? 10 : 3) * 60 * 1000);
        transaction.set(candidate.ref, {
          status: "processing",
          claimToken,
          ...(dispatchProtocol === 1 ? {
            dispatchProtocol: 1, dispatchGeneration: currentPolicy?.generation ?? null, sendAuthorizedClaimToken: null,
          } : {}),
          claimedBy: bridgeId || "demac-wacli-bridge",
          claimedAt: FieldValue.serverTimestamp(),
          processingStartedAt: current.processingStartedAt || FieldValue.serverTimestamp(),
          leaseUntil,
          attempts: FieldValue.increment(1),
          ...(part ? { partAttempts: Number(current.partAttempts || 0) + 1 } : {}),
          updatedAt: FieldValue.serverTimestamp(),
        }, { merge: true });
        return {
          queueId: candidate.id,
          claimToken,
          ...(dispatchProtocol === 1 ? { dispatchGeneration: currentPolicy?.generation ?? null } : {}),
          to,
          text,
          media,
        };
      });
      if (command === discarded) {
        // Each terminal write removes that row from the query. A long outage
        // is drained over bounded polls, without skipping hidden later pages.
        if (++suppressed >= 20) return null;
      } else if (command) return command;
    }
    if (snapshot.docs.length < 50) return null;
    cursor = snapshot.docs[snapshot.docs.length - 1];
  }
}

// Opaque, short-lived retrieval capability bound to one actively claimed queue part.
// No permanent Firebase download token or URL is stored in appointment metadata.
exports.wacliBookingReferenceMedia = onRequest(
  { region: 'us-central1', memory: '512MiB', timeoutSeconds: 90, concurrency: 4 },
  async (request, response) => {
    response.set('Cache-Control', 'private, no-store');
    response.set('X-Content-Type-Options', 'nosniff');
    try {
      if (request.method !== 'GET') throw httpError(405, 'GET required.');
      const queueId = String(request.query.queueId || '');
      const claimToken = String(request.query.claimToken || '');
      if (!queueId || queueId.includes('/') || !claimToken) throw httpError(403, 'Unavailable reference.');
      const snapshot = await db.collection('whatsappOutboundQueue').doc(queueId).get();
      const record = snapshot.exists ? snapshot.data() : null;
      if (!record || record.provider !== 'wacli' || record.status !== 'processing' || timestampMillis(record.leaseUntil) <= Date.now()
          || !safeSecretEqual(claimToken, record.claimToken)) throw httpError(403, 'Unavailable reference.');
      const media = currentBundlePart(record)?.media;
      if (!media || !/^booking-references\/[^/]+\/[A-Za-z0-9_-]{8,100}$/.test(media.storagePath || '')) throw httpError(404, 'Unavailable reference.');
      // Office can create ordinary queue records under the existing rules. A queue
      // payload must never elevate access to another operator's unclaimed draft.
      const upload = await db.collection('bookingReferenceUploads').doc(media.storagePath.split('/').pop()).get();
      const file = upload.exists ? upload.data() : null;
      if (!file || file.status !== 'linked' || !record.appointmentId || file.appointmentId !== record.appointmentId
          || file.storagePath !== media.storagePath) throw httpError(403, 'Unavailable reference.');
      const [bytes] = await storage.bucket().file(file.storagePath).download();
      if (bytes.length > MAX_MEDIA_BYTES) throw httpError(413, 'Reference exceeds media limit.');
      response.set('Content-Type', file.mimeType || 'application/octet-stream');
      response.set('Content-Disposition', 'attachment');
      response.status(200).send(bytes);
    } catch (error) { response.status(error.statusCode || 500).json({ error: 'Reference media is unavailable.' }); }
  },
);

exports.wacliOutboundPoll = onRequest(
  {
    region: "us-central1",
    memory: "256MiB",
    timeoutSeconds: 30,
    secrets: [wacliBridgeToken],
  },
  async (request, response) => {
    if (request.method !== "POST") {
      response.set("Allow", "POST");
      response.status(405).send("Method not allowed");
      return;
    }
    if (!authorizedBridgeRequest(request)) {
      response.status(401).json({ error: "Unauthorized" });
      return;
    }
    try {
      const bridgeId = String(request.body?.bridgeId || "demac-wacli-bridge").trim().slice(0, 120);
      const dispatchProtocol = request.body?.dispatchProtocol;
      if (request.body?.action === 'authorizeSend') {
        const authorized = await authorizeOutboundSend({ ...request.body, bridgeId, dispatchProtocol });
        response.status(200).json({ ok: true, authorized });
        return;
      }
      if (request.body?.action) throw httpError(400, 'Unsupported outbound action.');
      const command = await claimOutboundCommand(bridgeId, dispatchProtocol);
      observeOutboundPoll(true);
      response.status(200).json({ ok: true, command });
    } catch (error) {
      observeOutboundPoll(false);
      const status = error?.statusCode || 500;
      if (status >= 500) logger.error("Could not poll wacli outbound queue.", error);
      response.status(status).json({ error: "Outbound poll failed" });
    }
  },
);

exports.wacliOutboundAck = onRequest(
  {
    region: "us-central1",
    memory: "256MiB",
    timeoutSeconds: 60,
    secrets: [wacliBridgeToken],
  },
  async (request, response) => {
    if (request.method !== "POST") {
      response.set("Allow", "POST");
      response.status(405).send("Method not allowed");
      return;
    }
    if (!authorizedBridgeRequest(request)) {
      response.status(401).json({ error: "Unauthorized" });
      return;
    }

    try {
      const queueId = String(request.body?.queueId || "").trim();
      const claimToken = String(request.body?.claimToken || "").trim();
      const sent = request.body?.sent === true;
      const reportedMessageId = String(request.body?.messageId || "").trim();
      const storeWarning = String(request.body?.storeWarning || "").trim().slice(0, 1000) || null;
      const errorMessage = String(request.body?.error || "WhatsApp send failed").trim().slice(0, 1500);
      if (!queueId || !claimToken || queueId.includes("/")) throw httpError(400, "queueId and claimToken are required.");

      const queueRef = db.collection("whatsappOutboundQueue").doc(queueId);
      let ackResult = null;
      await db.runTransaction(async (transaction) => {
        const queueSnapshot = await transaction.get(queueRef);
        if (!queueSnapshot.exists) throw httpError(404, "Outbound queue item not found.");
        const current = queueSnapshot.data() || {};

        if (current.lastAcknowledgedClaimToken === claimToken && current.lastAcknowledgedSent === sent) {
          ackResult = { alreadyAcknowledged: true, sent, messageId: current.messageId || null }; return;
        }
        if (current.status === "sent" && sent) {
          ackResult = { alreadyAcknowledged: true, messageId: current.messageId || reportedMessageId || queueId };
          return;
        }
        if (discardedByDispatch(current) && current.suppressedClaimToken === claimToken) {
          transaction.set(queueRef, {
            lastAcknowledgedClaimToken: claimToken, lastAcknowledgedSent: sent,
            lateTransportAck: { sent, messageId: sent ? reportedMessageId || null : null, at: FieldValue.serverTimestamp() },
          }, { merge: true });
          ackResult = { suppressed: true, sent };
          return;
        }
        if (current.status !== "processing" || current.claimToken !== claimToken) {
          throw httpError(409, "Outbound queue claim is no longer active.");
        }

        if (sent && current.dispatchProtocol === 1 && current.sendAuthorizedClaimToken !== claimToken) {
          throw httpError(409, 'Claim was never authorized for delivery.');
        }
        const bundlePart = currentBundlePart(current);
        const dispatchRef = outboundLockRef(current);
        const dispatch = await transaction.get(dispatchRef);
        if (bundlePart && dispatch?.data()?.activeQueueId !== queueId) throw httpError(409, 'Reference delivery ownership changed.');
        if (!sent && current.dispatchProtocol === 1 && (current.sendAuthorizedClaimToken === claimToken || request.body?.outcomeUnknown === true)) {
          discardClaim(transaction, queueSnapshot, dispatchRef, dispatch, UNCERTAIN_DELIVERY, FieldValue.serverTimestamp());
          transaction.set(queueRef, { lastAcknowledgedClaimToken: claimToken, lastAcknowledgedSent: false }, { merge: true });
          ackResult = { suppressed: true, sent: false };
          return;
        }
        if (!sent) {
          const failure = bundleFailure(current);
          transaction.set(queueRef, {
            ...failure,
            lastAcknowledgedClaimToken: claimToken, lastAcknowledgedSent: false,
            errorMessage,
            failedAt: FieldValue.serverTimestamp(),
            claimToken: null,
            leaseUntil: null,
            updatedAt: FieldValue.serverTimestamp(),
          }, { merge: true });
          if (failure.status === 'failed' && dispatch.data()?.activeQueueId === queueId) transaction.set(dispatchRef, { activeQueueId: null, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
          ackResult = { sent: false };
          return;
        }

        const messageId = reportedMessageId || (bundlePart ? `${queueId}-${bundlePart.index}` : queueId);
        const media = bundlePart?.media || (current.media && typeof current.media === 'object' ? current.media : null);
        const text = String(bundlePart ? bundlePart.text || '' : current.text || '');
        const bundlePatch = bundleAcknowledgement(current, messageId);
        const messageRef = db.collection("whatsappMessages").doc(safeDocumentId(messageId));
        let conversationRef = null;
        let conversationCurrent = null;
        if (current.conversationId) {
          conversationRef = db.collection("communicationConversations").doc(String(current.conversationId));
          const conversationSnapshot = await transaction.get(conversationRef);
          conversationCurrent = conversationSnapshot.exists ? conversationSnapshot.data() : {};
        }

        transaction.set(messageRef, {
          provider: "wacli",
          channel: "whatsapp",
          messageId,
          direction: "outbound",
          to: String(current.to || current.phone || current.recipient || "").trim(),
          type: outboundMediaKind(media),
          text,
          status: "sent",
          queueId,
          sentByUserId: current.createdByUserId || null,
          sentByName: current.createdByName || "DEMAC",
          bridgeResponse: { sent: true, messageId, storeWarning },
          createdAt: FieldValue.serverTimestamp(),
        }, { merge: true });
        transaction.set(queueRef, {
          status: "sent",
          ...(bundlePatch || {}),
          lastAcknowledgedClaimToken: claimToken, lastAcknowledgedSent: true,
          messageId,
          bridgeResponse: { sent: true, messageId, storeWarning },
          completedAt: FieldValue.serverTimestamp(),
          claimToken: null,
          leaseUntil: null,
          errorMessage: null,
          updatedAt: FieldValue.serverTimestamp(),
        }, { merge: true });

        if ((!bundlePart || bundlePatch?.status === 'sent') && dispatch.data()?.activeQueueId === queueId) transaction.set(dispatchRef, { activeQueueId: null, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
        if (conversationRef) {
          const recentMessages = mergeRecentMessages(conversationCurrent?.recentMessages, {
            id: messageId,
            at: new Date().toISOString(),
            author: current.createdByName || "DEMAC",
            role: "operator",
            text,
            status: "sent",
            mediaType: media ? outboundMediaKind(media) : null,
            mediaFileName: media?.fileName || media?.filename || null,
            mediaMimeType: media?.mimeType || null,
            mediaUrl: media?.url || null,
          });
          transaction.set(conversationRef, {
            provider: "wacli",
            channel: "whatsapp",
            status: conversationCurrent?.status === "escalated" ? "escalated" : "waiting_customer",
            unread: 0,
            lastMessageText: outboundPreview(text, media),
            lastActivityAt: FieldValue.serverTimestamp(),
            recentMessages,
            updatedAt: FieldValue.serverTimestamp(),
          }, { merge: true });
        }
        ackResult = { sent: true, messageId };
      });

      response.status(200).json({ ok: true, ...ackResult });
    } catch (error) {
      const status = Number(error?.statusCode || 500);
      if (status >= 500) logger.error("Could not acknowledge wacli outbound queue item.", error);
      response.status(status).json({ error: error?.message || "Outbound acknowledgement failed" });
    }
  },
);

exports.appendCommunicationInternalNote = onDocumentCreated(
  {
    document: "communicationInternalNotes/{noteId}",
    region: "us-central1",
    memory: "256MiB",
    timeoutSeconds: 30,
  },
  async (event) => {
    const snapshot = event.data;
    if (!snapshot) return;
    const note = snapshot.data() || {};
    if (!note.conversationId || !note.text) return;
    const conversationRef = db.collection("communicationConversations").doc(String(note.conversationId));
    await db.runTransaction(async (transaction) => {
      const conversationSnapshot = await transaction.get(conversationRef);
      if (!conversationSnapshot.exists) return;
      const current = conversationSnapshot.data() || {};
      const recentMessages = mergeRecentMessages(current.recentMessages, {
        id: snapshot.id,
        at: note.createdAt?.toDate?.().toISOString?.() || new Date().toISOString(),
        author: note.createdByName || "Internal note",
        role: "internal_note",
        text: note.text,
        status: "saved",
      });
      transaction.set(conversationRef, {
        recentMessages,
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true });
    });
  },
);

module.exports.conversationIngressState = conversationIngressState;
