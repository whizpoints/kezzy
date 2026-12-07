import makeWASocket, {
  DisconnectReason,
  fetchLatestWaWebVersion,
  Browsers,
  makeCacheableSignalKeyStore,
  DEFAULT_CONNECTION_CONFIG,
  BufferJSON,
  proto
} from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';
import NodeCache from 'node-cache';
import { useTursoAuthState } from './tursoAuth.js';
import { retryTelegramCall, uploadTelegramMedia } from './telegram.js';
import {
  getMappingByWaId,
  saveMapping,
  updateGroupStatus,
  saveMessageHistory,
  saveContact,
  getContact,
  getMessageHistoryByWaId,
  searchContacts,
  getAllMappings,
  updateMappingName,
  getContactsWithPhone,
  updateContactLid,
  hasProfileCardBeenPinned,
  getState,
  setState,
  deleteState
} from './db.js';
import { sanitizeTopicName, downloadWaMedia, getProfilePictureBuffer, unwrapWaMessage, parseVCard } from './media.js';

let sockInstance = null;
let activeAuthCleanup = null;
let hasAnnouncedConnected = false;
let latestQrString = null;
let latestQrBuffer = null;
let isInitializingWa = false;
let isRelinkingWa = false;
let lastRelinkTime = 0;
let lastAnnounceTime = 0;
let reconnectTimer = null;
let reconnectAttempts = 0;

// ================= QR MESSAGE TRACKING ================= //
// A pairing QR rotates roughly every 20 seconds. We only ever want a couple of
// them visible in Telegram, never a wall of them. The message IDs are persisted
// in Turso because the process restarts often on Render; without that, every
// restart posts a brand-new QR it can no longer edit or delete.
const MAX_VISIBLE_QR_MESSAGES = 3;
const QR_IDS_STATE_KEY = 'recent_qr_message_ids';
const BAD_SESSION_COUNT_STATE_KEY = 'wa_bad_session_count';

let recentQrMessageIds = [];
let qrIdsHydrated = false;
let qrHydrationPromise = null;
let pendingQrRender = null;
let qrRenderRunning = false;

async function hydrateQrMessageIds() {
  if (qrIdsHydrated) return;
  if (qrHydrationPromise) return qrHydrationPromise;

  qrHydrationPromise = (async () => {
    try {
      const raw = await getState(QR_IDS_STATE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          recentQrMessageIds = parsed
            .map(Number)
            .filter(n => Number.isInteger(n) && n > 0);
        }
      }
    } catch (_) {
    } finally {
      qrIdsHydrated = true;
      qrHydrationPromise = null;
    }
  })();

  return qrHydrationPromise;
}

async function persistQrMessageIds() {
  try {
    await setState(QR_IDS_STATE_KEY, JSON.stringify(recentQrMessageIds));
  } catch (_) {}
}

async function deleteQrMessage(bot, groupId, messageId) {
  if (!bot || !groupId || !messageId) return;
  try {
    await bot.telegram.deleteMessage(groupId, messageId);
  } catch (_) {}
}

async function pruneQrMessages(bot, groupId) {
  while (recentQrMessageIds.length > MAX_VISIBLE_QR_MESSAGES) {
    const oldId = recentQrMessageIds.shift();
    await deleteQrMessage(bot, groupId, oldId);
  }
  await persistQrMessageIds();
}

async function clearAllQrMessages(bot, groupId) {
  const ids = new Set(recentQrMessageIds);
  if (connectionStatus.qrMessageId) ids.add(connectionStatus.qrMessageId);

  recentQrMessageIds = [];
  connectionStatus.qrMessageId = null;
  await persistQrMessageIds();

  for (const id of ids) {
    await deleteQrMessage(bot, groupId, id);
  }
}

async function getBadSessionCount() {
  const raw = await getState(BAD_SESSION_COUNT_STATE_KEY);
  const count = Number(raw);
  return Number.isFinite(count) && count > 0 ? count : 0;
}

async function setBadSessionCount(count) {
  if (!count) {
    await deleteState(BAD_SESSION_COUNT_STATE_KEY);
    return;
  }
  await setState(BAD_SESSION_COUNT_STATE_KEY, count);
}

// Last WhatsApp Web protocol version that we know was accepted by the server.
// Cached so a transient failure of the live lookup does not fall back to an
// outdated (and rejected) version on the next reconnect.
let lastGoodWaVersion = null;

// Built-in revision known to be accepted. Used only when the live lookup and the
// cache are both unavailable. Deliberately NOT Baileys' bundled constant, which
// WhatsApp rejects with 405 (client_too_old).
const BUILTIN_WA_VERSION = [2, 3000, 1057611741];

function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
    if (typeof timer.unref === 'function') timer.unref();
    promise.then(
      value => { clearTimeout(timer); resolve(value); },
      err => { clearTimeout(timer); reject(err); }
    );
  });
}

function parseWaVersion(value) {
  if (!value) return null;
  const parts = String(value).trim().split(/[.,\s]+/).filter(Boolean).map(Number);
  if (parts.length !== 3 || parts.some(n => !Number.isFinite(n) || n < 0)) return null;
  return parts;
}

/**
 * Resolve the WhatsApp Web protocol version.
 *
 * IMPORTANT: Baileys' fetchLatestBaileysVersion() reads a version constant from
 * the Baileys GitHub repo, NOT from WhatsApp. During a WhatsApp client rollout
 * that constant can lag behind, and WhatsApp then refuses every handshake with
 * statusCode 405 ("Connection Failure") before any QR code is emitted.
 *
 * fetchLatestWaWebVersion() scrapes the live revision from web.whatsapp.com,
 * which is the value WhatsApp actually accepts. Some PaaS egress networks return
 * an unusable response for that lookup, so we also support an explicit override
 * and never fall back to the stale Baileys constant.
 */
async function resolveWaVersion() {
  // 0. Explicit override, e.g. WA_WEB_VERSION=2.3000.1057611741.
  const override = parseWaVersion(process.env.WA_WEB_VERSION);
  if (override) {
    lastGoodWaVersion = override;
    console.log(`📡 WhatsApp Web version: ${override.join('.')} (WA_WEB_VERSION override)`);
    return override;
  }

  // 1. Live revision from web.whatsapp.com (the value WhatsApp accepts).
  try {
    const res = await withTimeout(fetchLatestWaWebVersion(), 15000, 'WA web version lookup');
    if (res?.version && res.isLatest !== false) {
      lastGoodWaVersion = res.version;
      console.log(`📡 WhatsApp Web version: ${res.version.join('.')} (live)`);
      return res.version;
    }
    console.warn('⚠️ Live WhatsApp version lookup returned no usable revision:', res?.error?.message || 'unknown error');
  } catch (err) {
    console.warn('⚠️ Live WhatsApp version lookup failed:', err.message);
  }

  // 2. Reuse the version accepted earlier in this process.
  if (lastGoodWaVersion) {
    console.log(`📡 WhatsApp Web version: ${lastGoodWaVersion.join('.')} (cached)`);
    return lastGoodWaVersion;
  }

  // 3. Built-in known-good revision. Never fall back to Baileys' stale constant.
  console.warn(`⚠️ Using built-in WhatsApp Web version ${BUILTIN_WA_VERSION.join('.')}`);
  lastGoodWaVersion = BUILTIN_WA_VERSION;
  return BUILTIN_WA_VERSION;
}

let connectionStatus = {
  connected: false,
  userJid: null,
  qrMessageId: null,
  needsRelink: false,
  replaced: false,
  lastDisconnectCode: null,
  connectedAt: null,
  waVersion: null
};

export function getLatestQr() {
  return {
    qrString: latestQrString,
    qrBuffer: latestQrBuffer,
    connected: connectionStatus.connected,
    userJid: connectionStatus.userJid
  };
}

// Caches for retry counter, raw proto messages, and echo suppression
const msgRetryCounterCache = new NodeCache();
export const rawMessageCache = new NodeCache({ stdTTL: 86400, maxKeys: 5000 });
export const botSentMessageIds = new Set();
export const processedUpsertMessageIds = new Set();

// ================= OUTBOUND SEND QUEUE ================= //
// Messages sent from Telegram while WhatsApp is reconnecting are queued here
// instead of failing with "Connection Closed". The queue is flushed automatically
// as soon as the WhatsApp socket is open again.
const OUTBOUND_QUEUE_LIMIT = 200;
const OUTBOUND_QUEUE_TTL_MS = Math.max(
  30000,
  Number(process.env.WA_SEND_QUEUE_TIMEOUT_MS) || 120000
);

const outboundQueue = [];
let isFlushingOutbound = false;

function normalizeDestinations(jids) {
  const list = Array.isArray(jids) ? jids : [jids];
  return Array.from(new Set(list.filter(Boolean).map(jid => String(jid))));
}

/**
 * A socket can report `connected` in our status while the underlying WebSocket
 * has already started closing. Always verify both before sending.
 */
export function isWaSocketOpen(sock = sockInstance) {
  if (!sock || !connectionStatus.connected) return false;
  try {
    const ws = sock.ws;
    if (!ws) return false;
    if (typeof ws.isOpen === 'boolean') return ws.isOpen;
    if (typeof ws.readyState === 'number') return ws.readyState === 1; // WebSocket.OPEN
    return true;
  } catch (_) {
    return false;
  }
}

export function isWaConnected() {
  return isWaSocketOpen();
}

export function getOutboundQueueSize() {
  return outboundQueue.length;
}

function getDisconnectStatusCode(err) {
  return err?.output?.statusCode ?? err?.data?.statusCode ?? err?.statusCode ?? null;
}

function isConnectionClosedError(err) {
  const message = String(err?.message || err || '');
  const code = getDisconnectStatusCode(err);
  return (
    message.includes('Connection Closed') ||
    message.includes('Connection closed') ||
    message.includes('Connection Terminated') ||
    message.includes('Socket Error') ||
    message.includes('ECONNRESET') ||
    message.includes('EPIPE') ||
    code === DisconnectReason.connectionClosed ||
    code === DisconnectReason.connectionLost ||
    code === DisconnectReason.unavailableService
  );
}

function isTransientSendError(err) {
  const message = String(err?.message || err || '');
  const code = getDisconnectStatusCode(err);
  return (
    isConnectionClosedError(err) ||
    message.includes('Timed Out') ||
    message.includes('timed out') ||
    code === 408 ||
    code === 503
  );
}

function settleQueueEntry(entry, err, result) {
  if (!entry || entry.settled) return;
  entry.settled = true;
  if (entry.timer) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
  if (err) entry.reject(err);
  else entry.resolve(result);
}

async function attemptWaSend(sock, destinations, buildPayload, options = {}) {
  let lastErr = null;

  for (const destJid of destinations) {
    // Retry once on a transient timeout (not on a closed socket: that is queued).
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const payload = typeof buildPayload === 'function' ? buildPayload() : buildPayload;
        return await sock.sendMessage(destJid, payload, options);
      } catch (err) {
        lastErr = err;

        if (isConnectionClosedError(err)) {
          throw err;
        }

        if (isTransientSendError(err) && attempt === 0) {
          console.log(`WhatsApp send timed out to ${destJid}; retrying once...`);
          await new Promise(resolve => setTimeout(resolve, 1200));
          continue;
        }

        // A quoted reply can fail if the original message is unavailable.
        // Fall back to sending the same payload without the quote.
        if (options?.quoted) {
          try {
            const payload = typeof buildPayload === 'function' ? buildPayload() : buildPayload;
            return await sock.sendMessage(destJid, payload);
          } catch (quoteErr) {
            lastErr = quoteErr;
            if (isConnectionClosedError(quoteErr)) throw quoteErr;
          }
        }
        break;
      }
    }

    console.warn(`Failed sending to ${destJid}:`, lastErr?.message || lastErr);
  }

  throw lastErr || new Error('WhatsApp did not accept the message');
}

function removeQueueEntry(entry) {
  const index = outboundQueue.indexOf(entry);
  if (index !== -1) outboundQueue.splice(index, 1);
}

function enqueueWaSend(destinations, buildPayload, options, timeoutMs, onQueued) {
  if (outboundQueue.length >= OUTBOUND_QUEUE_LIMIT) {
    return Promise.reject(new Error('WhatsApp is reconnecting and the outbound queue is full. Please retry shortly.'));
  }

  return new Promise((resolve, reject) => {
    const entry = {
      destinations,
      buildPayload,
      options,
      resolve,
      reject,
      queuedAt: Date.now(),
      expiresAt: Date.now() + Math.max(30000, timeoutMs),
      settled: false,
      timer: null
    };

    entry.timer = setTimeout(() => {
      removeQueueEntry(entry);
      settleQueueEntry(entry, new Error(
        'WhatsApp is still reconnecting, so the message could not be delivered in time. Please send it again once the connection is restored.'
      ));
    }, Math.max(30000, timeoutMs));
    if (typeof entry.timer.unref === 'function') entry.timer.unref();

    outboundQueue.push(entry);
    console.log(`⏳ WhatsApp offline: queued outgoing message to ${destinations.join(', ')} (${outboundQueue.length} pending)`);

    if (typeof onQueued === 'function') {
      try {
        onQueued(outboundQueue.length);
      } catch (_) {}
    }
  });
}

/**
 * Send a WhatsApp message with automatic queueing while the socket is down.
 *
 * @param {string|string[]} jids One or more candidate JIDs (first working one wins)
 * @param {Function|object} buildPayload Payload builder (called once per attempt)
 * @param {object} options Baileys send options (e.g. { quoted })
 * @param {object} behavior { queue, timeoutMs, onQueued }
 * @returns {Promise<object>} The sent Baileys message
 */
export function sendWaMessage(jids, buildPayload, options = {}, behavior = {}) {
  const destinations = normalizeDestinations(jids);
  if (destinations.length === 0) {
    return Promise.reject(new Error('No WhatsApp destination JID was provided'));
  }

  const {
    queue = true,
    timeoutMs = OUTBOUND_QUEUE_TTL_MS,
    onQueued = null,
    onDelivered = null,
    onFailed = null,
    waitForQueue = true
  } = behavior || {};

  // When waitForQueue is false, return a lightweight "queued" marker right away
  // so a slow WhatsApp reconnect does not block Telegram update processing.
  const enqueueAndReturn = () => {
    const pending = enqueueWaSend(destinations, buildPayload, options, timeoutMs, onQueued);
    if (waitForQueue) return pending;

    pending
      .then(result => {
        if (typeof onDelivered === 'function') {
          try { onDelivered(result); } catch (_) {}
        }
      })
      .catch(err => {
        if (typeof onFailed === 'function') {
          try { onFailed(err); } catch (_) {}
        }
      });

    return Promise.resolve({ __queued: true, destinations });
  };

  const sock = sockInstance;
  if (isWaSocketOpen(sock)) {
    return attemptWaSend(sock, destinations, buildPayload, options).catch(err => {
      // The socket closed between our readiness check and sendMessage().
      // Queue the message instead of surfacing "Connection Closed" to the user.
      if (queue && isConnectionClosedError(err)) {
        return enqueueAndReturn();
      }
      throw err;
    });
  }

  if (!queue) {
    return Promise.reject(new Error('WhatsApp is not connected right now'));
  }

  return enqueueAndReturn();
}

export async function flushWaSendQueue() {
  if (isFlushingOutbound || outboundQueue.length === 0) return;
  if (!isWaSocketOpen()) return;

  isFlushingOutbound = true;
  try {
    while (outboundQueue.length > 0 && isWaSocketOpen()) {
      const entry = outboundQueue[0];

      if (entry.settled) {
        outboundQueue.shift();
        continue;
      }

      if (Date.now() > entry.expiresAt) {
        outboundQueue.shift();
        settleQueueEntry(entry, new Error(
          'WhatsApp reconnection took too long, so the queued message expired. Please send it again.'
        ));
        continue;
      }

      try {
        const sock = sockInstance;
        const result = await attemptWaSend(sock, entry.destinations, entry.buildPayload, entry.options);
        outboundQueue.shift();
        settleQueueEntry(entry, null, result);
        console.log(`✅ Delivered queued WhatsApp message to ${entry.destinations.join(', ')} (${outboundQueue.length} remaining)`);
      } catch (err) {
        if (isConnectionClosedError(err) || !isWaSocketOpen()) {
          console.log('⏳ WhatsApp dropped again while flushing the outbound queue; will retry on next connection.');
          break;
        }

        outboundQueue.shift();
        settleQueueEntry(entry, err);
        console.warn(`⚠️ Queued message rejected by WhatsApp: ${err.message}`);
      }
    }
  } finally {
    isFlushingOutbound = false;
  }
}

// Periodically expire stale queue entries and retry when the socket is back.
const outboundQueueSweeper = setInterval(() => {
  const now = Date.now();
  for (let i = outboundQueue.length - 1; i >= 0; i--) {
    const entry = outboundQueue[i];
    if (entry.settled || now > entry.expiresAt) {
      outboundQueue.splice(i, 1);
      settleQueueEntry(entry, new Error(
        'WhatsApp reconnection took too long, so the queued message expired. Please send it again.'
      ));
    }
  }
  if (outboundQueue.length > 0 && isWaSocketOpen()) {
    flushWaSendQueue().catch(() => {});
  }
}, 15000);
if (typeof outboundQueueSweeper.unref === 'function') outboundQueueSweeper.unref();

/**
 * Record message sent from Telegram to prevent echo and allow retry re-encryption
 */
export function recordBotSentMessage(msgId, messageProto) {
  if (!msgId) return;
  botSentMessageIds.add(msgId);
  if (messageProto) {
    rawMessageCache.set(msgId, messageProto);
  }
  if (botSentMessageIds.size > 2000) {
    const first = botSentMessageIds.values().next().value;
    botSentMessageIds.delete(first);
  }
}

function getTopicExtra(topicId, otherExtra = {}) {
  const extra = { ...otherExtra };
  if (topicId && topicId > 1) {
    extra.message_thread_id = topicId;
  }
  return extra;
}

export function getWaSocket() {
  return sockInstance;
}

export function getWaStatus() {
  return {
    ...connectionStatus,
    pendingSends: outboundQueue.length
  };
}

export function getAuthCleanup() {
  return activeAuthCleanup;
}

/**
 * Shared helper to extract and persist contact metadata from Baileys events
 */
export async function processContactData(c) {
  if (!c || !c.id) return null;
  const savedName = c.name || c.verifiedName || null;
  const pushName = c.notify || null;
  const bestName = savedName || pushName || null;

  let phone = null;
  let lid = null;

  // Extract phone number from id or jid
  if (c.id.endsWith('@s.whatsapp.net')) {
    phone = c.id.split('@')[0].split(':')[0];
  } else if (c.jid && c.jid.endsWith('@s.whatsapp.net')) {
    phone = c.jid.split('@')[0].split(':')[0];
  }

  // Extract LID from id or lid
  if (c.id.endsWith('@lid')) {
    lid = c.id.split(':')[0] + '@lid';
  } else if (c.lid && c.lid.endsWith('@lid')) {
    lid = c.lid.split(':')[0] + '@lid';
  }

  if (c.phoneNumber) {
    phone = String(c.phoneNumber).replace(/[^\d]/g, '');
  }

  await saveContact({
    waId: c.id,
    name: bestName,
    phoneNumber: phone,
    lid
  });

  return { waId: c.id, name: bestName, phone, lid };
}

/**
 * Resolve display name for message sender in groups and private chats
 * Priority 1: User's saved address book name
 * Priority 2: Public WhatsApp push name (+ phone)
 * Priority 3: Phone number (+254...)
 * Priority 4: Clean fallback
 */
export async function resolveSenderDisplayName(senderJid, pushName = null) {
  if (!senderJid) return pushName || 'Unknown';

  const contact = await getContact(senderJid);
  const savedName = contact?.name && contact.name.trim();
  const rawPhone = contact?.phone_number || (senderJid.endsWith('@s.whatsapp.net') ? senderJid.split('@')[0].split(':')[0] : null);
  const validPhone = rawPhone && rawPhone.length >= 7 && rawPhone !== '0' ? ` (+${rawPhone})` : '';

  // 1. Saved Address Book Contact Name (Highest Priority)
  if (savedName) {
    return `${savedName}${validPhone}`;
  }

  // 2. WhatsApp Public Push Name
  if (pushName && pushName.trim()) {
    return `${pushName.trim()}${validPhone}`;
  }

  // 3. Known Phone Number
  if (validPhone) {
    return `+${rawPhone}`;
  }

  // 4. Fallback for unmapped LID
  const cleanId = senderJid.split('@')[0].split(':')[0];
  if (senderJid.endsWith('@lid')) {
    return `WhatsApp User (${cleanId.slice(-4)})`;
  }

  return cleanId || 'Unknown';
}

/**
 * Resolve clean, saved display name with phone number for any WhatsApp chat/contact
 */
export async function resolveChatTitle(sock, jid, pushName = null) {
  if (!jid) return 'Unknown Chat';

  if (jid === '__storage_media__') {
    return '📁 Files & Media Storage';
  }

  // 1. WhatsApp Groups
  if (jid.endsWith('@g.us')) {
    try {
      const meta = await sock.groupMetadata(jid);
      if (meta?.subject) {
        return `👥 ${meta.subject}`;
      }
    } catch (_) {}
    return '👥 WhatsApp Group';
  }

  // 2. User's own notes/chat
  const myJid = sock?.user?.id?.split(':')[0]?.split('@')[0];
  const myLid = sock?.user?.lid?.split(':')[0]?.split('@')[0];
  const cleanId = jid.split('@')[0]?.split(':')[0];

  if ((myJid && cleanId === myJid) || (myLid && cleanId === myLid)) {
    return `📝 You (Notes) (+${myJid || ''})`.trim();
  }

  // 3. System / Broadcast
  if (cleanId === '0' || jid === '0@s.whatsapp.net' || cleanId === '+0' || !cleanId) {
    return '📱 WhatsApp System';
  }

  // 4. Look up contact in DB (resolves phone numbers, saved names, and privacy @lid)
  const contact = await getContact(jid);
  const dbName = contact?.name && contact.name.trim();
  const dbPhone = contact?.phone_number || (!contact?.wa_id?.includes('@lid') ? contact?.wa_id?.split('@')[0]?.split(':')[0] : null);
  const validPhone = dbPhone && dbPhone.length >= 7 && !dbPhone.includes('@') && dbPhone !== '0' ? ` (+${dbPhone})` : '';

  if (dbName && !dbName.startsWith('WhatsApp Contact') && !dbName.startsWith('WhatsApp User') && !/^\d+$/.test(dbName)) {
    return `${dbName}${validPhone}`;
  }

  // 5. If pushName is provided, persist it and use it
  if (pushName && pushName.trim() && !pushName.startsWith('WhatsApp Contact') && !pushName.startsWith('WhatsApp User')) {
    const cleanPush = pushName.trim();
    try {
      await saveContact({
        waId: jid,
        name: cleanPush,
        phoneNumber: dbPhone,
        lid: jid.endsWith('@lid') ? jid : (contact?.lid || null)
      });
    } catch (_) {}
    return `${cleanPush}${validPhone}`;
  }

  // 6. Query WhatsApp Real APIs for unmapped user (Business profile, status / bio)
  if (sock && jid) {
    // 6a. WhatsApp Business Profile (name, verified title, or category)
    try {
      const biz = await sock.getBusinessProfile(jid);
      if (biz?.name && biz.name.trim()) {
        const bName = biz.name.trim();
        await saveContact({ waId: jid, name: bName, phoneNumber: dbPhone, lid: jid.endsWith('@lid') ? jid : null }).catch(() => {});
        return `${bName}${validPhone}`;
      }
      if (biz?.description && biz.description.trim() && biz.description.length < 35) {
        return `${biz.description.trim()}${validPhone}`;
      }
    } catch (_) {}

    // 6b. WhatsApp Status / Bio (About)
    try {
      const stList = await sock.fetchStatus(jid);
      const stItem = stList?.[0]?.status;
      const stText = typeof stItem === 'string' ? stItem : stItem?.status;
      if (stText && stText.trim() && stText.length > 2 && stText.length < 35 && !stText.startsWith('http')) {
        return `${stText.trim()}${validPhone}`;
      }
    } catch (_) {}
  }

  // 7. If standard phone JID, show clean formatted phone number
  if (jid.endsWith('@s.whatsapp.net')) {
    const phone = jid.split('@')[0]?.split(':')[0];
    if (phone && phone.length >= 7 && phone !== '0') {
      return `+${phone}`;
    }
  }

  // 8. If contact has a known phone number in DB
  if (dbPhone && dbPhone.length >= 7 && dbPhone !== '0') {
    return `+${dbPhone}`;
  }

  // 9. Fallback for unmapped LID
  if (jid.endsWith('@lid')) {
    return `WhatsApp User (${cleanId.slice(-4)})`;
  }

  return cleanId && cleanId.length < 15 ? `+${cleanId}` : 'WhatsApp Contact';
}

/**
 * Force WhatsApp Baileys to download the full address book and contact mutations
 */
export async function resyncContactsAndAppState(sock) {
  if (!sock) return;
  console.log('🔄 Triggering full App State sync for contacts & address book...');
  const collections = ['critical_unblock_low', 'critical_block', 'regular_high', 'regular_low', 'regular'];
  try {
    await sock.resyncAppState(collections, true);
    console.log('✅ App State Sync request dispatched successfully.');
  } catch (err) {
    console.warn('App state sync notice:', err.message);
  }
}

// In-memory set to prevent duplicate profile cards during active runtime
const pinnedCardTopics = new Set();

/**
 * Generate and pin profile picture card at the top of a topic
 */
export async function ensurePinnedProfileCard(sock, bot, groupId, topicId, waId, chatName) {
  if (!bot || !groupId || !topicId || !waId) return;
  if (waId === '__storage_media__' || waId === '0@s.whatsapp.net') return;

  // 1. In-memory deduplication check
  if (pinnedCardTopics.has(topicId)) return;

  // 2. Persistent DB deduplication check
  try {
    const alreadyPinned = await hasProfileCardBeenPinned(topicId);
    if (alreadyPinned) {
      pinnedCardTopics.add(topicId);
      return;
    }
  } catch (_) {}

  // Reserve immediately in RAM to prevent race condition with parallel sync workers
  pinnedCardTopics.add(topicId);

  try {
    if (waId.endsWith('@g.us')) {
      const buffer = await getProfilePictureBuffer(sock, waId, chatName);
      if (buffer) {
        const caption =
          `👥 <b>${escapeHtml(chatName)}</b>\n` +
          `💬 <b>WhatsApp Group</b>\n\n` +
          `📌 <i>Pinned Group Info</i>`;

        let card = await uploadTelegramMedia('sendPhoto', {
          chatId: groupId,
          topicId,
          caption,
          parseMode: 'HTML'
        }, buffer, 'group.jpg', 'photo').catch(async () => {
          return await retryTelegramCall(() =>
            bot.telegram.sendPhoto(
              groupId,
              { source: buffer, filename: 'group.jpg' },
              {
                message_thread_id: topicId,
                caption,
                parse_mode: 'HTML'
              }
            ), 2, 800
          ).catch(() => null);
        });

        if (card) {
          await bot.telegram.pinChatMessage(groupId, card.message_id, {
            disable_notification: true
          }).catch(() => {});

          await saveMessageHistory({
            waMessageId: `pinned_group_${topicId}`,
            tgMessageId: card.message_id,
            waChatId: waId,
            tgTopicId: topicId,
            senderWaId: 'me',
            contentText: caption,
            mediaType: 'profile_card',
            rawMessage: null
          }).catch(() => {});
        }
      }
      return;
    }

    const contact = await getContact(waId);
    const name = contact?.name || chatName.replace(/\s*\(\+.*\)/, '') || 'WhatsApp Contact';
    const phone = contact?.phone_number || (waId.includes('@s.whatsapp.net') ? waId.split('@')[0] : null);

    const buffer = await getProfilePictureBuffer(sock, waId, name, phone);
    if (!buffer) return;

    const caption =
      `👤 <b>${escapeHtml(name)}</b>\n` +
      `📞 <code>+${phone || 'Unsaved'}</code>\n` +
      `💬 <b>WhatsApp Direct Chat</b>\n\n` +
      `📌 <i>Pinned Profile Card</i>`;

    let card = await uploadTelegramMedia('sendPhoto', {
      chatId: groupId,
      topicId,
      caption,
      parseMode: 'HTML'
    }, buffer, 'profile.jpg', 'photo').catch(async () => {
      return await retryTelegramCall(() =>
        bot.telegram.sendPhoto(
          groupId,
          { source: buffer, filename: 'profile.jpg' },
          {
            message_thread_id: topicId,
            caption,
            parse_mode: 'HTML'
          }
        ), 2, 800
      ).catch(() => null);
    });

    if (card) {
      await bot.telegram.pinChatMessage(groupId, card.message_id, {
        disable_notification: true
      }).catch(() => {});

      await saveMessageHistory({
        waMessageId: `pinned_card_${topicId}`,
        tgMessageId: card.message_id,
        waChatId: waId,
        tgTopicId: topicId,
        senderWaId: 'me',
        contentText: caption,
        mediaType: 'profile_card',
        rawMessage: null
      }).catch(() => {});
    }
  } catch (err) {
    // Ignore rate limits or temporary pin errors gracefully
  }
}

/**
 * Generate Telegram inline reply buttons for forwarded WhatsApp messages
 */
export function makeReplyMarkup(msgKey, isFromMe, mediaType = 'text', groupId = null, storageTopicId = null) {
  if (isFromMe || !msgKey?.id) return undefined;
  const buttons = [
    { text: '💬 Reply', callback_data: `wa_reply:${msgKey.id}` }
  ];
  if (mediaType !== 'text' && storageTopicId && groupId) {
    const cleanGid = String(groupId).replace('-100', '');
    buttons.push({ text: '📁 Storage', url: `https://t.me/c/${cleanGid}/${storageTopicId}` });
  }
  return { inline_keyboard: [buttons] };
}

/**
 * Automatically check and upgrade Telegram topic name if a better contact name was discovered
 */
export async function renameTopicIfBetter(sock, bot, groupId, c) {
  if (!c || !c.id || !bot) return;

  const targetWaId = c.id;
  const candidateLid = c.lid || (targetWaId.endsWith('@lid') ? targetWaId : null);
  const candidatePhone = c.phoneNumber || (targetWaId.endsWith('@s.whatsapp.net') ? targetWaId.split('@')[0].split(':')[0] : null);

  let mapping = await getMappingByWaId(targetWaId);
  if (!mapping && candidateLid) {
    mapping = await getMappingByWaId(candidateLid);
  }
  if (!mapping && candidatePhone) {
    mapping = await getMappingByWaId(`${candidatePhone}@s.whatsapp.net`);
  }

  if (!mapping) return;

  const isGeneric =
    mapping.chat_name.startsWith('WhatsApp Contact') ||
    mapping.chat_name.startsWith('WhatsApp User') ||
    /^\d+$/.test(mapping.chat_name) ||
    mapping.chat_name.includes('(+0)');

  const resolved = await resolveChatTitle(sock, mapping.wa_id, c.name);
  const safe = sanitizeTopicName(resolved);

  if (safe !== mapping.chat_name && (isGeneric || (!mapping.chat_name.includes('(+') && safe.includes('(+')))) {
    try {
      await retryTelegramCall(async () => {
        await bot.telegram.editForumTopic(groupId, mapping.tg_topic_id, { name: safe });
      }, 2, 800);
      await updateMappingName(mapping.wa_id, safe);
      console.log(`✨ Renamed topic ${mapping.tg_topic_id} from "${mapping.chat_name}" to "${safe}" on contact update.`);
    } catch (err) {
      if (!err.message?.includes('TOPIC_NOT_MODIFIED')) {
        console.warn(`Could not rename topic ${mapping.tg_topic_id}:`, err.message);
      }
    }
  }
}

/**
 * Synchronize contacts, register own account, and rename all existing forum topics
 * to their clean saved address book names and phone numbers.
 */
export async function syncContactsAndTopics(sock, bot, groupId) {
  if (!sock) {
    throw new Error('WhatsApp socket is not connected');
  }

  console.log('🔄 Auditing forum topic titles and contact mappings...');

  // Pre-create and ensure Storage Vault Topic exists on startup
  await getOrCreateStorageTopic(bot, groupId);

  // 1. Register own account LID
  if (sock.user) {
    const myPhone = sock.user.id?.split(':')[0]?.split('@')[0];
    const myLid = sock.user.lid ? `${sock.user.lid.split(':')[0]}@lid` : null;
    if (myPhone) {
      await saveContact({
        waId: `${myPhone}@s.whatsapp.net`,
        name: sock.user.name || 'You',
        phoneNumber: myPhone,
        lid: myLid
      });
      if (myLid) {
        await saveContact({
          waId: myLid,
          name: 'You (Notes)',
          phoneNumber: myPhone,
          lid: myLid
        });
      }
    }
  }

  // 2. Trigger app state resync to pull address book
  await resyncContactsAndAppState(sock);

  // 3. Batch resolve WhatsApp LIDs for all contacts with phone numbers
  try {
    const contactsWithPhone = await getContactsWithPhone();
    if (contactsWithPhone.length > 0) {
      console.log(`📱 Resolving LIDs for ${contactsWithPhone.length} phone contacts via onWhatsApp...`);
      const chunkSize = 25;
      for (let i = 0; i < contactsWithPhone.length; i += chunkSize) {
        const chunk = contactsWithPhone.slice(i, i + chunkSize);
        const phones = chunk.map(c => c.phone_number);
        try {
          const results = await sock.onWhatsApp(...phones);
          if (Array.isArray(results)) {
            for (const res of results) {
              if (res.exists && res.lid) {
                const phone = res.jid.split('@')[0]?.split(':')[0];
                const matching = chunk.find(c => c.phone_number === phone);
                const contactName = matching?.name || null;
                await updateContactLid(phone, res.lid);
                await saveContact({
                  waId: res.lid,
                  name: contactName,
                  phoneNumber: phone,
                  lid: res.lid
                });
              }
            }
          }
        } catch (onWaErr) {
          console.warn('onWhatsApp batch query note:', onWaErr.message);
        }
        await new Promise(r => setTimeout(r, 400));
      }
    }
  } catch (err) {
    console.warn('LID resolution note:', err.message);
  }

  // 4. Audit existing Telegram Forum Topics
  const allMappings = await getAllMappings();
  console.log(`📋 Auditing ${allMappings.length} forum topics for name updates...`);
  let renamedCount = 0;

  for (const mapping of allMappings) {
    if (mapping.wa_id === '__storage_media__') continue;
    const resolvedTitle = await resolveChatTitle(sock, mapping.wa_id);
    const safeTitle = sanitizeTopicName(resolvedTitle);

    const isGeneric =
      mapping.chat_name.startsWith('WhatsApp Contact') ||
      mapping.chat_name.startsWith('WhatsApp User') ||
      /^\d+$/.test(mapping.chat_name) ||
      mapping.chat_name.includes('(+0)');

    const hasBetterName = safeTitle !== mapping.chat_name && (isGeneric || (!mapping.chat_name.includes('(+') && safeTitle.includes('(+')));

    if (hasBetterName) {
      try {
        await retryTelegramCall(async () => {
          await bot.telegram.editForumTopic(groupId, mapping.tg_topic_id, {
            name: safeTitle
          });
        }, 2, 800);
        await updateMappingName(mapping.wa_id, safeTitle);
        renamedCount++;
        console.log(`✨ Renamed topic ${mapping.tg_topic_id} from "${mapping.chat_name}" to "${safeTitle}"`);
        await new Promise(r => setTimeout(r, 600)); // Respect Telegram rate limits
      } catch (err) {
        if (!err.message?.includes('TOPIC_NOT_MODIFIED')) {
          console.warn(`Could not rename topic ${mapping.tg_topic_id}:`, err.message);
        }
      }
    }

    // Ensure 1:1 chat topics have their pinned profile photo cards
    if (!mapping.is_group && mapping.wa_id !== '__storage_media__' && mapping.wa_id !== '0@s.whatsapp.net') {
      await ensurePinnedProfileCard(sock, bot, groupId, mapping.tg_topic_id, mapping.wa_id, safeTitle);
    }
  }

  console.log(`✅ Topic synchronization complete: ${renamedCount} topics updated.`);
  return { contactsCount: allMappings.length, renamedCount };
}

/**
 * Automatically fetch and import ALL participating WhatsApp groups into Telegram topics
 */
export async function syncAllGroups(sock, bot, groupId) {
  if (!sock) throw new Error('WhatsApp is not connected');
  console.log('👥 Fetching all participating WhatsApp groups...');

  let groups = {};
  try {
    groups = await sock.groupFetchAllParticipating();
  } catch (err) {
    console.error('Error fetching participating groups:', err.message);
    return { total: 0, created: 0, updated: 0 };
  }

  const groupJids = Object.keys(groups);
  console.log(`Found ${groupJids.length} participating WhatsApp groups.`);

  let createdCount = 0;
  let updatedCount = 0;

  for (const jid of groupJids) {
    const meta = groups[jid];
    const subject = meta?.subject || 'WhatsApp Group';
    const safeTitle = sanitizeTopicName(`👥 ${subject}`);
    const isAnnouncement = !!meta?.announce;
    const myJid = sock.user?.id?.split(':')[0] + '@s.whatsapp.net';
    const part = meta?.participants?.find(p => p.id === myJid);
    const isAdmin = part?.admin === 'admin' || part?.admin === 'superadmin';

    await saveContact({
      waId: jid,
      name: safeTitle
    });

    const existing = await getMappingByWaId(jid);
    if (!existing) {
      try {
        const topic = await bot.telegram.createForumTopic(groupId, safeTitle);
        await saveMapping({
          waId: jid,
          topicId: topic.message_thread_id,
          chatName: safeTitle,
          isGroup: true,
          isAnnouncement,
          isAdmin
        });

        if (isAnnouncement && !isAdmin) {
          await bot.telegram.closeForumTopic(groupId, topic.message_thread_id).catch(() => {});
        }

        const avatarBuffer = await getProfilePictureBuffer(sock, jid);
        if (avatarBuffer) {
          const card = await retryTelegramCall(() =>
            bot.telegram.sendPhoto(
              groupId,
              { source: avatarBuffer },
              {
                message_thread_id: topic.message_thread_id,
                caption: `📸 <b>${safeTitle}</b>\nGroup ID: <code>${jid}</code>\nMembers: ${meta.participants?.length || 0}`,
                parse_mode: 'HTML'
              }
            ), 2, 800
          ).catch(async () => {
            return await uploadTelegramMedia('sendPhoto', {
              chatId: groupId,
              topicId: topic.message_thread_id,
              caption: `📸 <b>${safeTitle}</b>\nGroup ID: <code>${jid}</code>\nMembers: ${meta.participants?.length || 0}`,
              parseMode: 'HTML'
            }, avatarBuffer, 'group.jpg', 'photo').catch(() => null);
          });

          if (card) {
            await bot.telegram.pinChatMessage(groupId, card.message_id, {
              disable_notification: true
            }).catch(() => {});
          }
        }

        createdCount++;
        console.log(`✨ Imported group topic: "${safeTitle}"`);
        await new Promise(r => setTimeout(r, 600)); // Respect Telegram rate limits
      } catch (err) {
        console.error(`Failed to create topic for group ${subject}:`, err.message);
      }
    } else {
      if (existing.chat_name !== safeTitle) {
        try {
          await bot.telegram.editForumTopic(groupId, existing.tg_topic_id, { name: safeTitle });
          await updateMappingName(jid, safeTitle);
          updatedCount++;
        } catch (_) {}
      }
    }
  }

  console.log(`✅ Groups sync complete: ${createdCount} created, ${updatedCount} updated.`);
  return { total: groupJids.length, created: createdCount, updated: updatedCount };
}

let storageTopicId = null;

/**
 * Get or create dedicated Storage topic in Telegram for all files and media
 */
export async function getOrCreateStorageTopic(bot, groupId) {
  if (storageTopicId) return storageTopicId;

  const existing = await getMappingByWaId('__storage_media__');
  if (existing) {
    storageTopicId = existing.tg_topic_id;
    return storageTopicId;
  }

  try {
    const topic = await bot.telegram.createForumTopic(groupId, '📁 Files & Media Storage');
    storageTopicId = topic.message_thread_id;

    await saveMapping({
      waId: '__storage_media__',
      topicId: storageTopicId,
      chatName: '📁 Files & Media Storage',
      isGroup: false
    });

    const card = await bot.telegram.sendMessage(
      groupId,
      `📁 <b>Files & Media Storage Vault</b>\n\n` +
      `All photos, documents (PDF, Word, etc.), voice notes, and videos from all your WhatsApp groups and private chats are automatically backed up here for quick browsing without scrolling through conversations.`,
      {
        message_thread_id: storageTopicId,
        parse_mode: 'HTML'
      }
    );

    await bot.telegram.pinChatMessage(groupId, card.message_id, {
      disable_notification: true
    }).catch(() => {});

    console.log(`✨ Created dedicated Storage topic (ID: ${storageTopicId})`);
    return storageTopicId;
  } catch (err) {
    console.error('Failed to create Storage topic:', err.message);
    return null;
  }
}

/**
 * Mirror media file to the dedicated Storage Vault topic with rate limit backoff retry
 */
export async function mirrorMediaToStorage(bot, groupId, { mediaType, buffer, filename, caption = '', chatTitle, senderName, timeStr }, maxRetries = 2) {
  try {
    const sTopicId = await getOrCreateStorageTopic(bot, groupId);
    if (!sTopicId) return;

    let storageCaption = `📁 <b>${escapeHtml(chatTitle || 'WhatsApp')}</b>\n`;
    if (senderName) {
      storageCaption += `👤 <b>From:</b> ${escapeHtml(senderName)}\n`;
    }
    if (timeStr) {
      storageCaption += `🕒 <i>${timeStr}</i>\n`;
    }
    if (caption) {
      storageCaption += `\n💬 ${escapeHtml(caption)}`;
    }
    storageCaption = storageCaption.trim();

    const extra = {
      message_thread_id: sTopicId,
      caption: storageCaption,
      parse_mode: 'HTML'
    };

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        if (mediaType === 'image') {
          await bot.telegram.sendPhoto(groupId, { source: buffer }, extra).catch(() =>
            uploadTelegramMedia('sendPhoto', { chatId: groupId, topicId: sTopicId, caption: storageCaption, parseMode: 'HTML' }, buffer, 'photo.jpg', 'photo')
          );
        } else if (mediaType === 'document') {
          await bot.telegram.sendDocument(groupId, { source: buffer, filename: filename || 'file' }, extra).catch(() =>
            uploadTelegramMedia('sendDocument', { chatId: groupId, topicId: sTopicId, caption: storageCaption, parseMode: 'HTML' }, buffer, filename || 'file', 'document')
          );
        } else if (mediaType === 'voice') {
          await bot.telegram.sendVoice(groupId, { source: buffer }, extra).catch(() =>
            uploadTelegramMedia('sendVoice', { chatId: groupId, topicId: sTopicId, caption: storageCaption, parseMode: 'HTML' }, buffer, 'voice.ogg', 'voice')
          );
        } else if (mediaType === 'audio') {
          await bot.telegram.sendAudio(groupId, { source: buffer, filename: filename || 'audio.mp3' }, extra).catch(() =>
            uploadTelegramMedia('sendAudio', { chatId: groupId, topicId: sTopicId, caption: storageCaption, parseMode: 'HTML' }, buffer, filename || 'audio.mp3', 'audio')
          );
        } else if (mediaType === 'video') {
          await bot.telegram.sendVideo(groupId, { source: buffer }, extra).catch(() =>
            uploadTelegramMedia('sendVideo', { chatId: groupId, topicId: sTopicId, caption: storageCaption, parseMode: 'HTML' }, buffer, 'video.mp4', 'video')
          );
        }
        break;
      } catch (sendErr) {
        if (sendErr.parameters?.retry_after && attempt < maxRetries) {
          const waitSec = sendErr.parameters.retry_after + 1;
          await new Promise(r => setTimeout(r, waitSec * 1000));
          continue;
        }
        throw sendErr;
      }
    }
  } catch (err) {
    console.warn('Storage vault mirror note:', err.message);
  }
}

export async function initWhatsApp({
  client,
  sessionId = 'main_wa_session',
  bot,
  groupId,
  generalTopicId = 1
}) {
  // Clear any pending reconnect timer
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  if (isInitializingWa) {
    console.log('⚠️ WhatsApp initialization is already in progress, skipping duplicate call.');
    return sockInstance;
  }
  isInitializingWa = true;

  // Reconnect scheduler that also survives failed initialization attempts
  // (for example a temporary Turso/network error while reconnecting).
  const scheduleWaReconnect = (delay) => {
    if (reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      initWhatsApp({ client, sessionId, bot, groupId, generalTopicId }).catch(err => {
        console.warn('WhatsApp re-initialization failed; will retry:', err.message);
        reconnectAttempts = Math.min(reconnectAttempts + 1, 10);
        scheduleWaReconnect(Math.min(3000 * Math.pow(1.5, reconnectAttempts - 1), 30000));
      });
    }, delay);
  };

  try {
    // Ensure previous socket is cleanly terminated before creating a new one
    if (sockInstance) {
      console.log('Cleaning up existing socket instance before re-initializing...');
      try {
        sockInstance._isClosing = true;
        sockInstance.ev.removeAllListeners();
        sockInstance.end();
      } catch (_) {}
      sockInstance = null;
    }

    if (activeAuthCleanup) {
      try {
        if (typeof activeAuthCleanup.cleanup === 'function') {
          await activeAuthCleanup.cleanup();
        } else if (typeof activeAuthCleanup === 'function') {
          activeAuthCleanup();
        }
      } catch (_) {}
      activeAuthCleanup = null;
    }

    // A fresh socket is being created. Until it reports `open`, the previous
    // "connected" flag is stale — otherwise a QR emitted during this handshake
    // could be suppressed (or an old session could look connected).
    connectionStatus.connected = false;
    connectionStatus.connectedAt = null;

    const authData = await useTursoAuthState(client, sessionId);
    const { state, saveCreds } = authData;
    activeAuthCleanup = authData;

    const version = await resolveWaVersion();
    connectionStatus.waVersion = version ? version.join('.') : null;

    const sock = makeWASocket({
      ...(version ? { version } : {}),
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'silent' }))
      },
      logger: pino({ level: 'silent' }),
      browser: Browsers.ubuntu('Chrome'),
      msgRetryCounterCache,
      makeSignalRepository: (auth) => {
        const repo = DEFAULT_CONNECTION_CONFIG.makeSignalRepository(auth);
        const originalDecryptMessage = repo.decryptMessage.bind(repo);

        repo.decryptMessage = async ({ jid, type, ciphertext }) => {
          try {
            return await originalDecryptMessage({ jid, type, ciphertext });
          } catch (err) {
            const isBadMacOrSessionErr =
              err?.message?.includes('Bad MAC') ||
              err?.message?.includes('No matching sessions') ||
              err?.name === 'SessionError';

            if (isBadMacOrSessionErr) {
              const addr = repo.jidToSignalProtocolAddress(jid);
              const sessionKey = typeof addr === 'string' ? addr : addr.toString();
              console.warn(`🛡️ Signal session decryption failure for ${sessionKey} (${err.message}). Auto-clearing corrupted session to trigger clean re-keying...`);
              try {
                await auth.keys.set({ session: { [sessionKey]: null } });
              } catch (clearErr) {
                console.warn(`Could not clear corrupted session ${sessionKey}:`, clearErr.message);
              }
            }
            throw err;
          }
        };

        return repo;
      },
      getMessage: async (key) => {
        if (!key || !key.id) return undefined;

        // 1. Instant RAM lookup (0ms)
        const cached = rawMessageCache.get(key.id);
        if (cached) return cached;

        // 2. Query Turso database message_history for persistent cross-restart retry resolution
        try {
          const row = await getMessageHistoryByWaId(key.id);
          if (row) {
            if (row.raw_message) {
              const parsed = JSON.parse(row.raw_message, BufferJSON.reviver);
              const protoMsg = proto.Message.fromObject(parsed);
              rawMessageCache.set(key.id, protoMsg);
              return protoMsg;
            }
            if (row.content_text) {
              const protoMsg = { conversation: row.content_text };
              rawMessageCache.set(key.id, protoMsg);
              return protoMsg;
            }
          }
        } catch (err) {
          console.warn(`⚠️ getMessage DB lookup note for ${key.id}:`, err.message);
        }

        return undefined;
      },
      syncFullHistory: true,
      shouldSyncHistoryMessage: () => true,
      defaultQueryTimeoutMs: 60000
    });

    sockInstance = sock;

    // Listen for creds updates
    sock.ev.on('creds.update', async (update) => {
      saveCreds(update);
      if (update?.myAppStateKeyId) {
        console.log('🔑 New app state sync key received, triggering background address book sync...');
        setTimeout(() => {
          resyncContactsAndAppState(sock).catch(() => {});
        }, 1500);
      }
    });

    /**
     * Render the current pairing QR into Telegram.
     *
     * Picks the newest known QR message and edits it in place. Only when that
     * message can no longer be edited (deleted, or older than Telegram's 48h
     * edit window) do we post a replacement. After every post we prune so no
     * more than MAX_VISIBLE_QR_MESSAGES remain, even across process restarts.
     */
    const renderQrToTelegram = async (qrString) => {
      // The session may have opened while this render was queued. Never post a
      // QR (or resurrect a deleted one) once we are actually connected.
      if (connectionStatus.connected && !connectionStatus.needsRelink) {
        pendingQrRender = null;
        return;
      }

      await hydrateQrMessageIds();
      latestQrString = qrString;

      const qrBuffer = await QRCode.toBuffer(qrString, { width: 400, margin: 2 });
      latestQrBuffer = qrBuffer;

      // Render ASCII QR in terminal / console for instant scan
      try {
        const terminalQr = await QRCode.toString(qrString, { type: 'terminal', small: true });
        console.log('\n' + terminalQr);
        console.log('📱 Scan the QR code above or view at https://kezzy.onrender.com/qr to link WhatsApp.\n');
      } catch (_) {}

      const captionText = '📱 <b>Link WhatsApp:</b>\nScan this QR code in <b>WhatsApp > Linked Devices</b> to start the bridge.\n\n🌐 <b>Live Web View:</b> https://kezzy.onrender.com/qr';

      let targetId = recentQrMessageIds[recentQrMessageIds.length - 1] || connectionStatus.qrMessageId || null;

      if (targetId) {
        try {
          await retryTelegramCall(async () => {
            await bot.telegram.editMessageMedia(
              groupId,
              targetId,
              undefined,
              {
                type: 'photo',
                media: { source: qrBuffer, filename: 'qr.png' },
                caption: captionText,
                parse_mode: 'HTML'
              }
            );
          }, 2, 800);
          connectionStatus.qrMessageId = targetId;
          await pruneQrMessages(bot, groupId);
          return;
        } catch (editErr) {
          console.warn('Could not edit existing QR message, replacing it:', editErr.message);
          await deleteQrMessage(bot, groupId, targetId);
          recentQrMessageIds = recentQrMessageIds.filter(id => id !== targetId);
          if (connectionStatus.qrMessageId === targetId) connectionStatus.qrMessageId = null;
          await persistQrMessageIds();
        }
      }

      // Send fresh photo with retry and native multipart upload fallback
      let sent = null;
      try {
        sent = await retryTelegramCall(async () => {
          return await bot.telegram.sendPhoto(
            groupId,
            { source: qrBuffer, filename: 'qr.png' },
            getTopicExtra(generalTopicId, {
              caption: captionText,
              parse_mode: 'HTML'
            })
          );
        }, 2, 800);
      } catch (telegrafErr) {
        console.warn('Telegraf QR upload failed, falling back to native multipart upload:', telegrafErr.message);
        sent = await uploadTelegramMedia('sendPhoto', {
          chatId: groupId,
          topicId: generalTopicId,
          caption: captionText,
          parseMode: 'HTML'
        }, qrBuffer, 'qr.png', 'photo').catch(e => {
          console.error('Native QR upload error:', e.message);
          return null;
        });
      }

      if (sent?.message_id) {
        recentQrMessageIds.push(sent.message_id);
        connectionStatus.qrMessageId = sent.message_id;
        await persistQrMessageIds();
        await pruneQrMessages(bot, groupId);
      }
    };

    // Coalesce rapid QR rotations: only the newest QR is rendered, and renders
    // never overlap (overlapping edits were causing delete+resend storms).
    const scheduleQrRender = (qrString) => {
      pendingQrRender = qrString;
      if (qrRenderRunning) return;
      qrRenderRunning = true;
      (async () => {
        try {
          while (pendingQrRender) {
            const current = pendingQrRender;
            pendingQrRender = null;
            try {
              await renderQrToTelegram(current);
            } catch (err) {
              console.error('Failed to send QR to Telegram after retries:', err.message);
            }
          }
        } finally {
          qrRenderRunning = false;
        }
      })();
    };

    // Connection events (QR, Connected, Disconnected)
    sock.ev.on('connection.update', async (update) => {
      // If this socket was intentionally closed, ignore events from it
      if (sock._isClosing) return;

      // Ignore events from a socket that a newer initialization has replaced.
      // This is what caused a stale socket to keep posting QR codes while the
      // live socket reported "Connected".
      if (sockInstance && sockInstance !== sock) return;

      const { connection, lastDisconnect, qr } = update;

      // Handle QR code generation for linking
      if (qr) {
        // A healthy session is already connected: a QR from any socket is stale
        // or comes from a duplicate connection. Never ask the user to scan it.
        if (connectionStatus.connected && !connectionStatus.needsRelink) {
          console.log('ℹ️ Ignoring stale QR event: WhatsApp session is already connected.');
          return;
        }

        if (pendingQrRender === qr) return;

        console.log('⚡ New WhatsApp QR Code generated');
        connectionStatus.needsRelink = true;
        latestQrString = qr;
        scheduleQrRender(qr);
      }

      if (connection === 'open') {
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        reconnectAttempts = 0;
        connectionStatus.connected = true;
        connectionStatus.userJid = sock.user?.id || connectionStatus.userJid;
        connectionStatus.needsRelink = false;
        connectionStatus.replaced = false;
        connectionStatus.lastDisconnectCode = null;
        connectionStatus.connectedAt = Date.now();
        latestQrString = null;
        latestQrBuffer = null;
        console.log('✅ WhatsApp connection opened successfully as:', connectionStatus.userJid);

        // Deliver anything the user sent from Telegram while we were reconnecting.
        flushWaSendQueue().catch(err => console.warn('Outbound queue flush error:', err.message));

        // Remove every pairing QR we posted (including ones persisted from a
        // previous process) so they do not linger in the General topic.
        pendingQrRender = null;
        try {
          await hydrateQrMessageIds();
          await clearAllQrMessages(bot, groupId);
        } catch (qrCleanupErr) {
          console.warn('QR cleanup note:', qrCleanupErr.message);
        }

        // A successful open means the stored session is healthy again.
        setBadSessionCount(0).catch(() => {});

        // Resync Baileys app state to pull full address book and group names
        setTimeout(async () => {
          try {
            await resyncContactsAndAppState(sock);
          } catch (syncErr) {
            console.warn('App state resync warning:', syncErr.message);
          }
        }, 2000);

        // Pre-create and ensure Storage Vault Topic exists on startup
        await getOrCreateStorageTopic(bot, groupId);

        // Only announce once every 10 minutes to prevent flooding Telegram chat on reboots/reconnects
        const now = Date.now();
        if (!hasAnnouncedConnected && now - lastAnnounceTime > 600000) {
          hasAnnouncedConnected = true;
          lastAnnounceTime = now;
          await bot.telegram.sendMessage(
            groupId,
            `🟢 <b>WhatsApp Bridge Online:</b> Logged in as <code>${sock.user.id.split(':')[0]}</code>. Ready to route messages.`,
            getTopicExtra(generalTopicId, {
              parse_mode: 'HTML'
            })
          ).catch(() => {});
        }

        // Trigger automatic background contact LID resolution, topic renaming, and all groups sync
        setTimeout(async () => {
          try {
            await syncContactsAndTopics(sock, bot, groupId);
            await syncAllGroups(sock, bot, groupId);
          } catch (err) {
            console.warn('Initial background sync error:', err.message);
          }
        }, 4000);
      }

      if (connection === 'close') {
        connectionStatus.connected = false;
        connectionStatus.connectedAt = null;
        latestQrString = null;
        latestQrBuffer = null;

        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const statusMessage = lastDisconnect?.error?.message;
        connectionStatus.lastDisconnectCode = statusCode ?? null;
        const isReplaced = statusCode === DisconnectReason.connectionReplaced;
        const isLoggedOut = statusCode === DisconnectReason.loggedOut;
        const isBadSession =
          statusCode === DisconnectReason.badSession ||
          statusCode === DisconnectReason.multideviceMismatch;
        // WhatsApp refuses the handshake with 405 when the advertised WA Web
        // client version is too old. This is NOT a revoked session, so we must
        // never delete the auth state for it - just retry with a fresh version.
        const isClientTooOld = statusCode === 405;

        console.log(`🔴 WhatsApp disconnected. Reason code: ${statusCode}${statusMessage ? ` (${statusMessage})` : ''}. Replaced: ${isReplaced}. LoggedOut: ${isLoggedOut}. BadSession: ${isBadSession}. ClientTooOld: ${isClientTooOld}`);

        if (sock._isClosing) {
          return;
        }

        // CRITICAL: never leave a dead socket in the global slot. If we do,
        // every Telegram -> WhatsApp send fails with "Connection Closed".
        sock._isClosing = true;
        if (sockInstance === sock) sockInstance = null;
        try {
          sock.ev.removeAllListeners();
        } catch (_) {}

        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }

        // Stop and flush the old auth adapter before any session reset so it
        // cannot re-insert stale keys after we delete the session.
        const stopAuthAdapter = async () => {
          if (!activeAuthCleanup) return;
          try {
            if (typeof activeAuthCleanup.cleanup === 'function') {
              await activeAuthCleanup.cleanup();
            } else if (typeof activeAuthCleanup === 'function') {
              await activeAuthCleanup();
            }
          } catch (_) {}
          activeAuthCleanup = null;
        };

        // If the connection was replaced by another copy of the bridge (440),
        // the other copy is usually a Render deploy that is about to shut down.
        // Never park this instance forever, or the new deploy can end up idle
        // while the phone still shows the device as linked. Retry with a long
        // backoff instead, so a deploy handover recovers automatically.
        if (isReplaced) {
          connectionStatus.replaced = true;
          connectionStatus.needsRelink = false;
          await stopAuthAdapter();
          reconnectAttempts++;
          const delay = Math.min(30000 * Math.pow(1.6, Math.max(0, reconnectAttempts - 1)), 300000);
          console.warn(`⚠️ Connection replaced by another copy of the bridge. Retrying in ${Math.round(delay / 1000)}s in case that copy is shutting down (common during deploys)...`);
          scheduleWaReconnect(delay);
          return;
        }

        connectionStatus.replaced = false;

        // A real logout (401) means WhatsApp revoked the linked device. Only in
        // this case is deleting the stored auth state the correct action.
        if (isLoggedOut) {
          connectionStatus.needsRelink = true;
          hasAnnouncedConnected = false;
          console.log('🔴 WhatsApp session was logged out (device unlinked). Generating a fresh QR code (topics and history preserved)...');
          await stopAuthAdapter();
          try {
            await client.execute({
              sql: 'DELETE FROM wa_auth_sessions WHERE session_id = ?',
              args: [sessionId]
            });
          } catch (_) {}
          await setBadSessionCount(0);

          await bot.telegram.sendMessage(
            groupId,
            '⚠️ <b>WhatsApp needs to be linked again.</b>\n\n' +
            '• A fresh QR code is being generated in the General topic.\n' +
            '• All Telegram topics, chats and message history are preserved.\n' +
            '• Messages sent here meanwhile are queued and delivered after reconnection.',
            getTopicExtra(generalTopicId, {
              parse_mode: 'HTML'
            })
          ).catch(() => {});

          scheduleWaReconnect(3000);
          return;
        }

        // A "bad session" (500) or multi-device mismatch (411) is frequently a
        // transient handshake/decryption failure, NOT a revoked device. The
        // phone still shows the bridge as linked in this case. Wiping the auth
        // state immediately is what forced unnecessary re-scans, so retry the
        // stored session a few times first and only reset after repeated fails.
        if (isBadSession) {
          await stopAuthAdapter();
          const consecutiveFails = (await getBadSessionCount()) + 1;
          await setBadSessionCount(consecutiveFails);

          if (consecutiveFails < 3) {
            connectionStatus.needsRelink = false;
            reconnectAttempts++;
            const delay = Math.min(5000 * Math.pow(2, reconnectAttempts - 1), 60000);
            console.warn(`⚠️ WhatsApp reported a bad session (${statusCode}). Keeping the stored session and retrying in ${Math.round(delay / 1000)}s (attempt ${consecutiveFails}/3)...`);
            scheduleWaReconnect(delay);
            return;
          }

          connectionStatus.needsRelink = true;
          hasAnnouncedConnected = false;
          console.log('🔴 WhatsApp session failed 3 times in a row. Generating a fresh QR code (topics and history preserved)...');
          try {
            await client.execute({
              sql: 'DELETE FROM wa_auth_sessions WHERE session_id = ?',
              args: [sessionId]
            });
          } catch (_) {}
          await setBadSessionCount(0);

          await bot.telegram.sendMessage(
            groupId,
            '⚠️ <b>WhatsApp needs to be linked again.</b>\n\n' +
            '• The stored session failed repeatedly, so a fresh QR code is being generated in the General topic.\n' +
            '• All Telegram topics, chats and message history are preserved.\n' +
            '• Messages sent here meanwhile are queued and delivered after reconnection.',
            getTopicExtra(generalTopicId, {
              parse_mode: 'HTML'
            })
          ).catch(() => {});

          scheduleWaReconnect(3000);
          return;
        }

        // WhatsApp rejected our advertised client version (405). Keep the
        // session intact and retry with a freshly resolved live version. Use a
        // slower backoff so we do not hammer WhatsApp if this ever recurs.
        if (isClientTooOld) {
          await stopAuthAdapter();
          reconnectAttempts++;
          const delay = Math.min(15000 * Math.pow(1.25, Math.max(0, reconnectAttempts - 1)), 120000);
          console.warn(`⏳ WhatsApp rejected the client version (405). Retrying in ${Math.round(delay / 1000)}s with a freshly resolved version...`);
          scheduleWaReconnect(delay);
          return;
        }

        // Standard network reconnect with exponential backoff.
        // Flush any pending Signal keys/creds now, so an abrupt restart during
        // the reconnect cannot leave a partially persisted (broken) session.
        await stopAuthAdapter();
        reconnectAttempts++;
        const delay = Math.min(3000 * Math.pow(1.5, reconnectAttempts - 1), 15000);
        console.log(`🔄 Attempting WhatsApp reconnection in ${Math.round(delay / 1000)}s (attempt ${reconnectAttempts})...`);
        scheduleWaReconnect(delay);
      }
    });

  // ================= 1. SYNC CONTACTS & PHONE NUMBER SHARES ================= //
  sock.ev.on('contacts.upsert', async (contacts) => {
    for (const c of contacts) {
      await processContactData(c);
      await renameTopicIfBetter(sock, bot, groupId, c);
    }
  });

  sock.ev.on('contacts.update', async (updates) => {
    for (const c of updates) {
      await processContactData(c);
      await renameTopicIfBetter(sock, bot, groupId, c);
    }
  });

  // Listen for WhatsApp phone number sharing for LIDs
  sock.ev.on('chats.phoneNumberShare', async ({ lid, jid }) => {
    if (!lid || !jid) return;
    console.log(`📱 Received phone number share: LID ${lid} -> JID ${jid}`);
    const phone = jid.split('@')[0]?.split(':')[0];
    const existing = await getContact(jid);
    const name = existing?.name || null;

    await saveContact({
      waId: jid,
      name,
      phoneNumber: phone,
      lid
    });

    // Check if topic exists for this LID and rename it
    const mapping = await getMappingByWaId(lid);
    if (mapping) {
      const newTitle = await resolveChatTitle(sock, lid);
      const safeTitle = sanitizeTopicName(newTitle);
      if (safeTitle !== mapping.chat_name) {
        try {
          await bot.telegram.editForumTopic(groupId, mapping.tg_topic_id, { name: safeTitle });
          await updateMappingName(lid, safeTitle);
          console.log(`✨ Automatically renamed topic ${mapping.tg_topic_id} to "${safeTitle}" on phone number share.`);
        } catch (_) {}
      }
    }
  });

  // ================= 2. PROCESS CHATS & UPDATE TOPIC NAMES ================= //
  sock.ev.on('chats.upsert', async (chats) => {
    console.log(`📥 Received chats.upsert with ${chats.length} chats`);
    for (const chat of chats) {
      const waId = chat.id;
      if (!waId || waId === 'status@broadcast' || waId.includes('@newsletter')) continue;

      await processContactData({
        id: chat.id,
        jid: chat.pnJid || chat.id,
        lid: chat.lidJid || (chat.id.endsWith('@lid') ? chat.id : null),
        name: chat.name || chat.displayName || null
      });

      // Upgrade existing topic name if it currently has raw digits, (+0), or generic fallback
      const existing = await getMappingByWaId(waId);
      if (existing) {
        if (/^\d+$/.test(existing.chat_name) || existing.chat_name.includes('(+0)') || existing.chat_name.startsWith('WhatsApp')) {
          const newTitle = await resolveChatTitle(sock, waId, chat.name || chat.displayName);
          const safeTitle = sanitizeTopicName(newTitle);
          if (safeTitle !== existing.chat_name && !/^\d+$/.test(safeTitle)) {
            try {
              await bot.telegram.editForumTopic(groupId, existing.tg_topic_id, { name: safeTitle });
              await updateMappingName(waId, safeTitle);
              console.log(`✨ Upgraded existing topic ${existing.tg_topic_id} name from "${existing.chat_name}" to "${safeTitle}"`);
            } catch (_) {}
          }
        }
      }
    }
  });

  sock.ev.on('chats.update', async (chats) => {
    for (const chat of chats) {
      if (!chat.id) continue;
      await processContactData({
        id: chat.id,
        jid: chat.pnJid || chat.id,
        lid: chat.lidJid || (chat.id.endsWith('@lid') ? chat.id : null),
        name: chat.name || chat.displayName || null
      });
    }
  });

  // ================= 3. HISTORICAL MESSAGES CATCHUP WITH REAL MEDIA ================= //
  sock.ev.on('messaging-history.set', async ({ chats, contacts, messages, isLatest }) => {
    try {
      console.log(`📥 Received history sync package: ${chats?.length || 0} chats, ${contacts?.length || 0} contacts, ${messages?.length || 0} messages`);

      // 1. Process chats metadata
      if (chats && chats.length > 0) {
        for (const chat of chats) {
          if (!chat.id) continue;
          await processContactData({
            id: chat.id,
            jid: chat.pnJid || chat.id,
            lid: chat.lidJid || (chat.id.endsWith('@lid') ? chat.id : null),
            name: chat.name || chat.displayName || null
          });
        }
      }

      // 2. Process contacts address book
      if (contacts && contacts.length > 0) {
        for (const c of contacts) {
          await processContactData(c);
        }
      }

    if (!messages || messages.length === 0) return;

    // Helper for sending history with full network error & rate limit retry
    const sendWithRetry = async (fn, maxRetries = 3) => {
      return await retryTelegramCall(fn, maxRetries, 1000);
    };

    // Group all historical messages by chat (no cutoff, so all files and school docs in the sync package are pulled)
    const messagesByChat = new Map();
    for (const m of messages) {
      if (!m.message) continue;
      const remoteJid = m.key.remoteJid;
      if (!remoteJid || remoteJid === 'status@broadcast' || remoteJid.includes('@newsletter')) continue;

      if (!messagesByChat.has(remoteJid)) {
        messagesByChat.set(remoteJid, []);
      }
      messagesByChat.get(remoteJid).push(m);
    }

    // Sort all chats with message history by most recent message timestamp
    const activeChats = Array.from(messagesByChat.keys()).sort((a, b) => {
      const msgsA = messagesByChat.get(a) || [];
      const msgsB = messagesByChat.get(b) || [];
      const lastA = msgsA[msgsA.length - 1]?.messageTimestamp || 0;
      const lastB = msgsB[msgsB.length - 1]?.messageTimestamp || 0;
      return Number(lastB) - Number(lastA);
    });

    console.log(`⏳ Backfilling ${activeChats.length} chats & groups into Telegram topics with full attachments...`);

    for (const chatJid of activeChats) {
      const isGroup = chatJid.endsWith('@g.us');
      let mapping = await getMappingByWaId(chatJid);

      if (!mapping) {
        // Extract best display name from incoming messages in this chat
        const msgs = messagesByChat.get(chatJid) || [];
        const incomingWithPush = msgs.find(m => !m.key.fromMe && m.pushName);
        const bestPushName = incomingWithPush?.pushName || null;

        if (bestPushName) {
          try {
            await saveContact({
              waId: chatJid,
              name: bestPushName,
              lid: chatJid.endsWith('@lid') ? chatJid : null
            });
          } catch (_) {}
        }

        const resolvedTitle = await resolveChatTitle(sock, chatJid, bestPushName);
        const safeTitle = sanitizeTopicName(resolvedTitle);

        try {
          const topic = await bot.telegram.createForumTopic(groupId, safeTitle);
          mapping = await saveMapping({
            waId: chatJid,
            topicId: topic.message_thread_id,
            chatName: safeTitle,
            isGroup
          });

          // Fetch & pin profile photo card asynchronously
          ensurePinnedProfileCard(sock, bot, groupId, topic.message_thread_id, chatJid, safeTitle).catch(() => {});

          await new Promise(r => setTimeout(r, 600));
        } catch (err) {
          console.error(`Failed to create topic for history chat ${chatJid}:`, err.message);
          continue;
        }
      }

      const topicId = mapping.tg_topic_id;
      const chatMsgs = messagesByChat.get(chatJid) || [];
      chatMsgs.sort((a, b) => Number(a.messageTimestamp || 0) - Number(b.messageTimestamp || 0));
      // Process up to 100 recent messages in the 31-day window
      const recentSlice = chatMsgs.slice(-100);

      for (const m of recentSlice) {
        const unwrapped = unwrapWaMessage(m.message);
        if (!unwrapped || Object.keys(unwrapped).length === 0) continue;

        const alreadySaved = await getMessageHistoryByWaId(m.key.id);
        const hasMedia = !!(unwrapped.imageMessage || unwrapped.documentMessage || unwrapped.audioMessage || unwrapped.videoMessage || unwrapped.contactMessage || unwrapped.contactsArrayMessage);

        // If already saved with actual binary media, skip. If saved previously with placeholder text, allow media backfill!
        if (alreadySaved && (!hasMedia || alreadySaved.media_type !== 'text')) {
          continue;
        }

        const isFromMe = !!m.key.fromMe;
        const senderJid = isGroup ? (m.key.participant || m.participant) : chatJid;
        const senderName = await resolveSenderDisplayName(senderJid, m.pushName);

        let timeStr = '';
        if (m.messageTimestamp) {
          const d = new Date(Number(m.messageTimestamp) * 1000);
          timeStr = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) + ' ' +
                    d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
        }

        let prefix = `🕒 <i>[Past - ${timeStr}]</i>\n`;
        if (isFromMe) {
          prefix += '📤 <b>[You (WhatsApp Phone)]:</b>\n';
        } else if (isGroup) {
          prefix += `<b>[${senderName}]:</b>\n`;
        }

        const msgContent = unwrapped;
        let sentTgMsg = null;
        let mediaType = 'text';
        let bodyText = '';

        try {
          // --- 1. Plain Text ---
          if (msgContent.conversation || msgContent.extendedTextMessage) {
            bodyText = msgContent.conversation || msgContent.extendedTextMessage?.text || '';
            const formatted = isFromMe
              ? `${prefix}<blockquote>${escapeHtml(bodyText)}</blockquote>`
              : `${prefix}${escapeHtml(bodyText)}`;

            const replyMarkup = makeReplyMarkup(m.key, isFromMe, 'text', groupId, storageTopicId);
            sentTgMsg = await sendWithRetry(() =>
              bot.telegram.sendMessage(groupId, formatted, {
                message_thread_id: topicId,
                parse_mode: 'HTML',
                reply_markup: replyMarkup
              })
            );
          }
          // --- 2. Image ---
          else if (msgContent.imageMessage) {
            mediaType = 'image';
            bodyText = msgContent.imageMessage.caption || '';
            const caption = `${prefix}${escapeHtml(bodyText)}`.trim();
            const buffer = await downloadWaMedia(m, sock);
            const replyMarkup = makeReplyMarkup(m.key, isFromMe, 'image', groupId, storageTopicId);
            if (buffer) {
              sentTgMsg = await uploadTelegramMedia('sendPhoto', {
                chatId: groupId,
                topicId,
                caption,
                parseMode: 'HTML',
                replyMarkup
              }, buffer, 'photo.jpg', 'photo').catch(async () => {
                return await sendWithRetry(() =>
                  bot.telegram.sendPhoto(groupId, { source: buffer, filename: 'photo.jpg' }, {
                    message_thread_id: topicId,
                    caption,
                    parse_mode: 'HTML',
                    reply_markup: replyMarkup
                  })
                );
              });

              // Mirror photo to dedicated Storage Vault
              await mirrorMediaToStorage(bot, groupId, {
                mediaType: 'image',
                buffer,
                filename: 'photo.jpg',
                caption: bodyText,
                chatTitle: mapping.chat_name,
                senderName: isFromMe ? 'You' : senderName,
                timeStr
              }).catch(() => {});
              await new Promise(r => setTimeout(r, 400));
            } else {
              sentTgMsg = await sendWithRetry(() =>
                bot.telegram.sendMessage(
                  groupId,
                  `${prefix}📷 <i>[Photo - WhatsApp media expired]</i>\n${escapeHtml(bodyText)}`.trim(),
                  { message_thread_id: topicId, parse_mode: 'HTML', reply_markup: replyMarkup }
                )
              );
            }
          }
          // --- 3. Document / PDF / File ---
          else if (msgContent.documentMessage) {
            mediaType = 'document';
            const doc = msgContent.documentMessage;
            bodyText = doc.caption || '';
            const fileName = doc.fileName || 'document';
            const caption = `${prefix}${escapeHtml(bodyText)}`.trim();
            const buffer = await downloadWaMedia(m, sock);
            const replyMarkup = makeReplyMarkup(m.key, isFromMe, 'document', groupId, storageTopicId);
            if (buffer) {
              sentTgMsg = await uploadTelegramMedia('sendDocument', {
                chatId: groupId,
                topicId,
                caption,
                parseMode: 'HTML',
                replyMarkup
              }, buffer, fileName, 'document').catch(async () => {
                return await sendWithRetry(() =>
                  bot.telegram.sendDocument(groupId, { source: buffer, filename: fileName }, {
                    message_thread_id: topicId,
                    caption,
                    parse_mode: 'HTML',
                    reply_markup: replyMarkup
                  })
                );
              });

              // Mirror document to dedicated Storage Vault
              await mirrorMediaToStorage(bot, groupId, {
                mediaType: 'document',
                buffer,
                filename: fileName,
                caption: bodyText,
                chatTitle: mapping.chat_name,
                senderName: isFromMe ? 'You' : senderName,
                timeStr
              }).catch(() => {});
              await new Promise(r => setTimeout(r, 400));
            } else {
              sentTgMsg = await sendWithRetry(() =>
                bot.telegram.sendMessage(
                  groupId,
                  `${prefix}📄 <i>[Document: ${escapeHtml(fileName)} - WhatsApp media expired]</i>\n${escapeHtml(bodyText)}`.trim(),
                  { message_thread_id: topicId, parse_mode: 'HTML', reply_markup: replyMarkup }
                )
              );
            }
          }
          // --- 4. Audio / Voice ---
          else if (msgContent.audioMessage) {
            const isVoice = !!msgContent.audioMessage.ptt;
            mediaType = isVoice ? 'voice' : 'audio';
            const buffer = await downloadWaMedia(m, sock);
            const replyMarkup = makeReplyMarkup(m.key, isFromMe, mediaType, groupId, storageTopicId);
            if (buffer) {
              if (isVoice) {
                sentTgMsg = await uploadTelegramMedia('sendVoice', {
                  chatId: groupId,
                  topicId,
                  caption: prefix.trim(),
                  parseMode: 'HTML',
                  replyMarkup
                }, buffer, 'voice.ogg', 'voice').catch(async () => {
                  return await sendWithRetry(() =>
                    bot.telegram.sendVoice(groupId, { source: buffer }, {
                      message_thread_id: topicId,
                      caption: prefix.trim(),
                      parse_mode: 'HTML',
                      reply_markup: replyMarkup
                    })
                  );
                });
              } else {
                sentTgMsg = await uploadTelegramMedia('sendAudio', {
                  chatId: groupId,
                  topicId,
                  caption: prefix.trim(),
                  parseMode: 'HTML',
                  replyMarkup
                }, buffer, 'audio.mp3', 'audio').catch(async () => {
                  return await sendWithRetry(() =>
                    bot.telegram.sendAudio(groupId, { source: buffer, filename: 'audio.mp3' }, {
                      message_thread_id: topicId,
                      caption: prefix.trim(),
                      parse_mode: 'HTML',
                      reply_markup: replyMarkup
                    })
                  );
                });
              }

              // Mirror audio to dedicated Storage Vault
              await mirrorMediaToStorage(bot, groupId, {
                mediaType: isVoice ? 'voice' : 'audio',
                buffer,
                filename: 'audio.mp3',
                caption: '',
                chatTitle: mapping.chat_name,
                senderName: isFromMe ? 'You' : senderName,
                timeStr
              }).catch(() => {});
              await new Promise(r => setTimeout(r, 400));
            } else {
              sentTgMsg = await sendWithRetry(() =>
                bot.telegram.sendMessage(
                  groupId,
                  `${prefix}🎤 <i>[Voice Note - WhatsApp media expired]</i>`,
                  { message_thread_id: topicId, parse_mode: 'HTML', reply_markup: replyMarkup }
                )
              );
            }
          }
          // --- 5. Video ---
          else if (msgContent.videoMessage) {
            mediaType = 'video';
            bodyText = msgContent.videoMessage.caption || '';
            const caption = `${prefix}${escapeHtml(bodyText)}`.trim();
            const buffer = await downloadWaMedia(m, sock);
            const replyMarkup = makeReplyMarkup(m.key, isFromMe, 'video', groupId, storageTopicId);
            if (buffer) {
              sentTgMsg = await uploadTelegramMedia('sendVideo', {
                chatId: groupId,
                topicId,
                caption,
                parseMode: 'HTML',
                replyMarkup
              }, buffer, 'video.mp4', 'video').catch(async () => {
                return await sendWithRetry(() =>
                  bot.telegram.sendVideo(groupId, { source: buffer, filename: 'video.mp4' }, {
                    message_thread_id: topicId,
                    caption,
                    parse_mode: 'HTML',
                    reply_markup: replyMarkup
                  })
                );
              });

              // Mirror video to dedicated Storage Vault
              await mirrorMediaToStorage(bot, groupId, {
                mediaType: 'video',
                buffer,
                filename: 'video.mp4',
                caption: bodyText,
                chatTitle: mapping.chat_name,
                senderName: isFromMe ? 'You' : senderName,
                timeStr
              }).catch(() => {});
              await new Promise(r => setTimeout(r, 400));
            } else {
              sentTgMsg = await sendWithRetry(() =>
                bot.telegram.sendMessage(
                  groupId,
                  `${prefix}🎥 <i>[Video - WhatsApp media expired]</i>\n${escapeHtml(bodyText)}`.trim(),
                  { message_thread_id: topicId, parse_mode: 'HTML', reply_markup: replyMarkup }
                )
              );
            }
          }
          // --- 6. Contact Card ---
          else if (msgContent.contactMessage || msgContent.contactsArrayMessage) {
            mediaType = 'contact';
            const contactsList = msgContent.contactsArrayMessage?.contacts || (msgContent.contactMessage ? [msgContent.contactMessage] : []);
            for (const card of contactsList) {
              const parsed = parseVCard(card.vcard, card.displayName);
              if (parsed.phone) {
                await saveContact({
                  waId: `${parsed.phone}@s.whatsapp.net`,
                  name: parsed.name,
                  phoneNumber: parsed.phone
                });
              }

              let topicLink = '';
              if (parsed.phone) {
                const contactMapping = await getMappingByWaId(`${parsed.phone}@s.whatsapp.net`);
                if (contactMapping) {
                  const cleanGroupId = String(groupId).replace(/^-100/, '');
                  topicLink = `\n👉 <a href="https://t.me/c/${cleanGroupId}/${contactMapping.tg_topic_id}">Open WhatsApp Topic</a>`;
                }
              }

              const formatted = `${prefix}👤 <b>Contact Shared:</b>\n` +
                `• <b>Name:</b> ${escapeHtml(parsed.name)}\n` +
                `• <b>Phone:</b> <code>+${escapeHtml(parsed.phone || 'N/A')}</code>` +
                topicLink;

              sentTgMsg = await sendWithRetry(() =>
                bot.telegram.sendMessage(groupId, formatted, {
                  message_thread_id: topicId,
                  parse_mode: 'HTML'
                })
              );
            }
          }

          if (sentTgMsg) {
            let rawMessageStr = null;
            try {
              if (m.message) {
                rawMessageStr = JSON.stringify(m.message, BufferJSON.replacer);
              }
            } catch (_) {}

            await saveMessageHistory({
              waMessageId: m.key.id,
              tgMessageId: sentTgMsg.message_id,
              waChatId: chatJid,
              tgTopicId: topicId,
              senderWaId: isFromMe ? 'me' : senderJid,
              contentText: bodyText,
              mediaType,
              rawMessage: rawMessageStr
            });
          }

          await new Promise(r => setTimeout(r, 500)); // Respect Telegram supergroup rate limit
        } catch (err) {
          console.error('Error forwarding history message:', err.message);
        }
      }
    }

    console.log('✅ History backfill complete!');
    } catch (syncErr) {
      console.error('History sync handler error:', syncErr.message);
    }
  });

  // ================= 4. INCOMING & PHONE-OUTGOING MESSAGES ================= //
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify' && type !== 'append') return;

    for (const m of messages) {
      if (!m.message) continue;

      const isFromMe = !!m.key.fromMe;
      const remoteJid = m.key.remoteJid;
      if (!remoteJid) continue;
      if (remoteJid === 'status@broadcast' || remoteJid.includes('@newsletter')) continue;

      // Cache raw message for retry decryption
      rawMessageCache.set(m.key.id, m.message);

      // If sent by Telegram bot, skip echo
      if (isFromMe && botSentMessageIds.has(m.key.id)) {
        botSentMessageIds.delete(m.key.id);
        continue;
      }

      // 1. RAM deduplication check
      if (processedUpsertMessageIds.has(m.key.id)) {
        continue;
      }

      // 2. Persistent DB deduplication check (prevents duplicate delivery if already processed in history sync or earlier session)
      const existingHistory = await getMessageHistoryByWaId(m.key.id);
      if (existingHistory) {
        processedUpsertMessageIds.add(m.key.id);
        continue;
      }

      processedUpsertMessageIds.add(m.key.id);
      if (processedUpsertMessageIds.size > 5000) {
        const first = processedUpsertMessageIds.values().next().value;
        processedUpsertMessageIds.delete(first);
      }

      const unwrapped = unwrapWaMessage(m.message);
      if (!unwrapped || Object.keys(unwrapped).length === 0) continue;

      const isGroup = remoteJid.endsWith('@g.us');
      const senderJid = isGroup ? (m.key.participant || m.participant) : remoteJid;

      // Only cache pushName if the sender does not already have a saved address book name
      if (m.pushName && m.pushName.trim()) {
        const cleanPush = m.pushName.trim();
        const existing = await getContact(senderJid);
        const hasSavedName = existing?.name && !existing.name.startsWith('WhatsApp') && !existing.name.startsWith('Contact ') && !existing.name.startsWith('+') && !/^\d+$/.test(existing.name);
        if (!hasSavedName) {
          await saveContact({
            waId: senderJid,
            name: cleanPush,
            lid: senderJid.endsWith('@lid') ? senderJid : null
          }).catch(() => {});
          if (remoteJid !== senderJid) {
            await saveContact({
              waId: remoteJid,
              name: cleanPush,
              lid: remoteJid.endsWith('@lid') ? remoteJid : null
            }).catch(() => {});
          }
        }
      }

      const senderName = await resolveSenderDisplayName(senderJid, m.pushName);

      // 1. Find or create Forum Topic
      let mapping = await getMappingByWaId(remoteJid);
      if (!mapping) {
        const resolvedTitle = await resolveChatTitle(sock, remoteJid, m.pushName);
        const safeTitle = sanitizeTopicName(resolvedTitle);
        let isAnnouncement = false;
        let isAdmin = false;

        if (isGroup) {
          try {
            const meta = await sock.groupMetadata(remoteJid);
            isAnnouncement = !!meta.announce;
            const myJid = sock.user.id.split(':')[0] + '@s.whatsapp.net';
            const part = meta.participants.find(p => p.id === myJid);
            isAdmin = part?.admin === 'admin' || part?.admin === 'superadmin';
          } catch (_) {}
        }

        try {
          const topic = await retryTelegramCall(() => bot.telegram.createForumTopic(groupId, safeTitle), 3, 1000);
          mapping = await saveMapping({
            waId: remoteJid,
            topicId: topic.message_thread_id,
            chatName: safeTitle,
            isGroup,
            isAnnouncement,
            isAdmin
          });

          if (isAnnouncement && !isAdmin) {
            await bot.telegram.closeForumTopic(groupId, mapping.tg_topic_id).catch(() => {});
          }

          // Fetch & pin profile photo card asynchronously in background
          ensurePinnedProfileCard(sock, bot, groupId, topic.message_thread_id, remoteJid, safeTitle).catch(() => {});

          console.log(`✨ Created new Telegram Topic "${safeTitle}" for ${remoteJid}`);
        } catch (err) {
          console.error('Failed to auto-create topic for incoming chat:', err);
          continue;
        }
      } else {
        // Upgrade topic name ONLY if it's currently generic (e.g. WhatsApp Contact, WhatsApp User, or raw digits)
        const currentTitle = mapping.chat_name || '';
        const isGeneric =
          currentTitle.startsWith('WhatsApp Contact') ||
          currentTitle.startsWith('WhatsApp User') ||
          currentTitle.startsWith('Contact ') ||
          currentTitle.includes('(+0)') ||
          /^\d+$/.test(currentTitle);

        if (isGeneric) {
          const resolved = await resolveChatTitle(sock, remoteJid, m.pushName || senderName);
          const safe = sanitizeTopicName(resolved);
          if (safe !== currentTitle && !/^\d+$/.test(safe) && !safe.startsWith('WhatsApp Contact') && !safe.startsWith('WhatsApp User')) {
            try {
              await retryTelegramCall(() => bot.telegram.editForumTopic(groupId, mapping.tg_topic_id, { name: safe }), 3, 1000);
              await updateMappingName(remoteJid, safe);
              mapping.chat_name = safe;
              console.log(`✨ Dynamically upgraded topic ${mapping.tg_topic_id} name from "${currentTitle}" to "${safe}"`);
            } catch (err) {
              if (!err.message?.includes('TOPIC_NOT_MODIFIED')) {
                console.warn(`Could not rename topic ${mapping.tg_topic_id}:`, err.message);
              }
            }
          }
        }
      }

      const topicId = mapping.tg_topic_id;

      let prefix = '';
      if (isFromMe) {
        prefix = '📤 <b>[You (WhatsApp Phone)]:</b>\n';
      } else if (isGroup) {
        prefix = `<b>[${senderName}]:</b>\n`;
      }

      try {
        let sentTgMsg = null;
        let mediaType = 'text';
        let bodyText = '';

        const msgContent = unwrapped;

        // Self-healing topic recovery wrapper with full retry on network glitches
        const sendWithTopicRecovery = async (sendFn) => {
          try {
            return await retryTelegramCall(() => sendFn(topicId), 3, 1000);
          } catch (err) {
            if (err.description?.includes('message thread not found') || err.message?.includes('message thread not found')) {
              console.log(`⚠️ Topic ${topicId} for ${remoteJid} was deleted in Telegram. Recreating topic...`);
              const resolvedTitle = await resolveChatTitle(sock, remoteJid, senderName);
              const safeTitle = sanitizeTopicName(resolvedTitle);
              const newTopic = await retryTelegramCall(() => bot.telegram.createForumTopic(groupId, safeTitle), 3, 1000);
              const newTopicId = newTopic.message_thread_id;

              try {
                await saveMapping({
                  waId: remoteJid,
                  topicId: newTopicId,
                  chatName: safeTitle,
                  isGroup: mapping.is_group,
                  isAnnouncement: mapping.is_announcement,
                  isAdmin: mapping.is_admin
                });
              } catch (dbErr) {
                console.warn('Warning: Failed to update mapping in Turso during recovery:', dbErr.message);
              }

              mapping.tg_topic_id = newTopicId;
              mapping.chat_name = safeTitle;
              await ensurePinnedProfileCard(sock, bot, groupId, newTopicId, remoteJid, safeTitle).catch(() => {});

              return await retryTelegramCall(() => sendFn(newTopicId), 3, 1000);
            }
            throw err;
          }
        };

        // --- 1. Plain Text Message ---
        if (msgContent.conversation || msgContent.extendedTextMessage) {
          bodyText = msgContent.conversation || msgContent.extendedTextMessage.text || '';
          const formatted = isFromMe
            ? `${prefix}<blockquote>${escapeHtml(bodyText)}</blockquote>`
            : `${prefix}${escapeHtml(bodyText)}`;

          const replyMarkup = makeReplyMarkup(m.key, isFromMe, 'text', groupId, storageTopicId);
          sentTgMsg = await sendWithTopicRecovery((tid) =>
            bot.telegram.sendMessage(
              groupId,
              formatted,
              {
                message_thread_id: tid,
                parse_mode: 'HTML',
                reply_markup: replyMarkup
              }
            )
          );
        }
        // --- 2. Image Message ---
        else if (msgContent.imageMessage) {
          mediaType = 'image';
          bodyText = msgContent.imageMessage.caption || '';
          const buffer = await downloadWaMedia(m, sock);
          const replyMarkup = makeReplyMarkup(m.key, isFromMe, 'image', groupId, storageTopicId);
          if (buffer) {
            sentTgMsg = await uploadTelegramMedia('sendPhoto', {
              chatId: groupId,
              topicId,
              caption: `${prefix}${escapeHtml(bodyText)}`,
              parseMode: 'HTML',
              replyMarkup
            }, buffer, 'photo.jpg', 'photo').catch(async () => {
              return await sendWithTopicRecovery((tid) =>
                bot.telegram.sendPhoto(
                  groupId,
                  { source: buffer, filename: 'photo.jpg' },
                  {
                    message_thread_id: tid,
                    caption: `${prefix}${escapeHtml(bodyText)}`,
                    parse_mode: 'HTML',
                    reply_markup: replyMarkup
                  }
                )
              ).catch(async () => {
                return await sendWithTopicRecovery((tid) =>
                  bot.telegram.sendMessage(
                    groupId,
                    `${prefix}📷 <b>[Photo]</b>\n${escapeHtml(bodyText)}`.trim(),
                    {
                      message_thread_id: tid,
                      parse_mode: 'HTML',
                      reply_markup: replyMarkup
                    }
                  )
                );
              });
            });
            await mirrorMediaToStorage(bot, groupId, {
              mediaType: 'image',
              buffer,
              filename: 'photo.jpg',
              caption: bodyText,
              chatTitle: mapping.chat_name,
              senderName: isFromMe ? 'You' : senderName,
              timeStr: new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })
            }).catch(() => {});
          } else {
            sentTgMsg = await sendWithTopicRecovery((tid) =>
              bot.telegram.sendMessage(
                groupId,
                `${prefix}📷 <i>[Photo - WhatsApp media stream pending or unavailable]</i>\n${escapeHtml(bodyText)}`.trim(),
                {
                  message_thread_id: tid,
                  parse_mode: 'HTML',
                  reply_markup: replyMarkup
                }
              )
            );
          }
        }
        // --- 3. Document / PDF / File ---
        else if (msgContent.documentMessage) {
          mediaType = 'document';
          const doc = msgContent.documentMessage;
          bodyText = doc.caption || '';
          const fileName = doc.fileName || 'document';
          const fileSize = doc.fileLength ? ` (${Math.round(doc.fileLength / 1024)} KB)` : '';
          const buffer = await downloadWaMedia(m, sock);
          const replyMarkup = makeReplyMarkup(m.key, isFromMe, 'document', groupId, storageTopicId);
          if (buffer) {
            sentTgMsg = await uploadTelegramMedia('sendDocument', {
              chatId: groupId,
              topicId,
              caption: `${prefix}${escapeHtml(bodyText)}`,
              parseMode: 'HTML',
              replyMarkup
            }, buffer, fileName, 'document').catch(async () => {
              return await sendWithTopicRecovery((tid) =>
                bot.telegram.sendDocument(
                  groupId,
                  { source: buffer, filename: fileName },
                  {
                    message_thread_id: tid,
                    caption: `${prefix}${escapeHtml(bodyText)}`,
                    parse_mode: 'HTML',
                    reply_markup: replyMarkup
                  }
                )
              ).catch(async () => {
                return await sendWithTopicRecovery((tid) =>
                  bot.telegram.sendMessage(
                    groupId,
                    `${prefix}📄 <b>[Document: ${escapeHtml(fileName)}${fileSize}]</b>\n${escapeHtml(bodyText)}`.trim(),
                    {
                      message_thread_id: tid,
                      parse_mode: 'HTML',
                      reply_markup: replyMarkup
                    }
                  )
                );
              });
            });
            await mirrorMediaToStorage(bot, groupId, {
              mediaType: 'document',
              buffer,
              filename: fileName,
              caption: bodyText,
              chatTitle: mapping.chat_name,
              senderName: isFromMe ? 'You' : senderName,
              timeStr: new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })
            }).catch(() => {});
          } else {
            sentTgMsg = await sendWithTopicRecovery((tid) =>
              bot.telegram.sendMessage(
                groupId,
                `${prefix}📄 <b>[Document: ${escapeHtml(fileName)}${fileSize}]</b>\n⚠️ <i>WhatsApp media stream pending or unavailable</i>\n${escapeHtml(bodyText)}`.trim(),
                {
                  message_thread_id: tid,
                  parse_mode: 'HTML',
                  reply_markup: replyMarkup
                }
              )
            );
          }
        }
        // --- 4. Audio / Voice Note ---
        else if (msgContent.audioMessage) {
          const isVoice = !!msgContent.audioMessage.ptt;
          mediaType = isVoice ? 'voice' : 'audio';
          const buffer = await downloadWaMedia(m, sock);
          const replyMarkup = makeReplyMarkup(m.key, isFromMe, mediaType, groupId, storageTopicId);
          if (buffer) {
            if (isVoice) {
              sentTgMsg = await uploadTelegramMedia('sendVoice', {
                chatId: groupId,
                topicId,
                caption: prefix ? prefix.trim() : undefined,
                parseMode: 'HTML',
                replyMarkup
              }, buffer, 'voice.ogg', 'voice').catch(async () => {
                return await sendWithTopicRecovery((tid) =>
                  bot.telegram.sendVoice(
                    groupId,
                    { source: buffer, filename: 'voice.ogg' },
                    {
                      message_thread_id: tid,
                      caption: prefix ? prefix.trim() : undefined,
                      parse_mode: 'HTML',
                      reply_markup: replyMarkup
                    }
                  )
                );
              });
            } else {
              sentTgMsg = await uploadTelegramMedia('sendAudio', {
                chatId: groupId,
                topicId,
                caption: prefix ? prefix.trim() : undefined,
                parseMode: 'HTML',
                replyMarkup
              }, buffer, 'audio.mp3', 'audio').catch(async () => {
                return await sendWithTopicRecovery((tid) =>
                  bot.telegram.sendAudio(
                    groupId,
                    { source: buffer, filename: 'audio.mp3' },
                    {
                      message_thread_id: tid,
                      caption: prefix ? prefix.trim() : undefined,
                      parse_mode: 'HTML',
                      reply_markup: replyMarkup
                    }
                  )
                );
              });
            }
            await mirrorMediaToStorage(bot, groupId, {
              mediaType: isVoice ? 'voice' : 'audio',
              buffer,
              filename: isVoice ? 'voice.ogg' : 'audio.mp3',
              caption: '',
              chatTitle: mapping.chat_name,
              senderName: isFromMe ? 'You' : senderName,
              timeStr: new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })
            }).catch(() => {});
          } else {
            sentTgMsg = await sendWithTopicRecovery((tid) =>
              bot.telegram.sendMessage(
                groupId,
                `${prefix}🎤 <i>[Voice/Audio - WhatsApp media stream pending or unavailable]</i>`,
                {
                  message_thread_id: tid,
                  parse_mode: 'HTML',
                  reply_markup: replyMarkup
                }
              )
            );
          }
        }
        // --- 5. Video Message ---
        else if (msgContent.videoMessage) {
          mediaType = 'video';
          bodyText = msgContent.videoMessage.caption || '';
          const buffer = await downloadWaMedia(m, sock);
          const replyMarkup = makeReplyMarkup(m.key, isFromMe, 'video', groupId, storageTopicId);
          if (buffer) {
            sentTgMsg = await uploadTelegramMedia('sendVideo', {
              chatId: groupId,
              topicId,
              caption: `${prefix}${escapeHtml(bodyText)}`,
              parseMode: 'HTML',
              replyMarkup
            }, buffer, 'video.mp4', 'video').catch(async () => {
              return await sendWithTopicRecovery((tid) =>
                bot.telegram.sendVideo(
                  groupId,
                  { source: buffer, filename: 'video.mp4' },
                  {
                    message_thread_id: tid,
                    caption: `${prefix}${escapeHtml(bodyText)}`,
                    parse_mode: 'HTML',
                    reply_markup: replyMarkup
                  }
                )
              );
            });
            await mirrorMediaToStorage(bot, groupId, {
              mediaType: 'video',
              buffer,
              filename: 'video.mp4',
              caption: bodyText,
              chatTitle: mapping.chat_name,
              senderName: isFromMe ? 'You' : senderName,
              timeStr: new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })
            }).catch(() => {});
          } else {
            sentTgMsg = await sendWithTopicRecovery((tid) =>
              bot.telegram.sendMessage(
                groupId,
                `${prefix}🎥 <i>[Video - WhatsApp media stream pending or unavailable]</i>\n${escapeHtml(bodyText)}`.trim(),
                {
                  message_thread_id: tid,
                  parse_mode: 'HTML',
                  reply_markup: replyMarkup
                }
              )
            );
          }
        }
        // --- 6. Sticker Message ---
        else if (msgContent.stickerMessage) {
          mediaType = 'sticker';
          const buffer = await downloadWaMedia(m, sock);
          const replyMarkup = makeReplyMarkup(m.key, isFromMe, 'sticker', groupId, storageTopicId);
          if (buffer) {
            sentTgMsg = await sendWithTopicRecovery((tid) =>
              bot.telegram.sendDocument(
                groupId,
                { source: buffer, filename: 'sticker.webp' },
                {
                  message_thread_id: tid,
                  caption: `${prefix}<i>[Sticker]</i>`,
                  parse_mode: 'HTML',
                  reply_markup: replyMarkup
                }
              )
            );
          }
        }
        // --- 7. Contact Card Message ---
        else if (msgContent.contactMessage || msgContent.contactsArrayMessage) {
          mediaType = 'contact';
          const contactsList = msgContent.contactsArrayMessage?.contacts || (msgContent.contactMessage ? [msgContent.contactMessage] : []);
          for (const card of contactsList) {
            const parsed = parseVCard(card.vcard, card.displayName);
            if (parsed.phone) {
              await saveContact({
                waId: `${parsed.phone}@s.whatsapp.net`,
                name: parsed.name,
                phoneNumber: parsed.phone
              });
            }

            let topicLink = '';
            if (parsed.phone) {
              const contactMapping = await getMappingByWaId(`${parsed.phone}@s.whatsapp.net`);
              if (contactMapping) {
                const cleanGroupId = String(groupId).replace(/^-100/, '');
                topicLink = `\n\n👉 <a href="https://t.me/c/${cleanGroupId}/${contactMapping.tg_topic_id}"><b>Click here to open WhatsApp Topic for ${escapeHtml(parsed.name)}</b></a>`;
              }
            }

            const formatted = `${prefix}👤 <b>Contact Shared:</b>\n` +
              `• <b>Name:</b> ${escapeHtml(parsed.name)}\n` +
              `• <b>Phone:</b> <code>+${escapeHtml(parsed.phone || 'N/A')}</code>` +
              topicLink;

            sentTgMsg = await sendWithTopicRecovery((tid) =>
              bot.telegram.sendMessage(groupId, formatted, {
                message_thread_id: tid,
                parse_mode: 'HTML'
              })
            );
          }
        }

        if (sentTgMsg) {
          let rawMessageStr = null;
          try {
            if (m.message) {
              rawMessageStr = JSON.stringify(m.message, BufferJSON.replacer);
            }
          } catch (_) {}

          await saveMessageHistory({
            waMessageId: m.key.id,
            tgMessageId: sentTgMsg.message_id,
            waChatId: remoteJid,
            tgTopicId: topicId,
            senderWaId: isFromMe ? 'me' : senderJid,
            contentText: bodyText,
            mediaType,
            rawMessage: rawMessageStr
          });
        }
      } catch (err) {
        console.error(`Error forwarding WhatsApp message from ${remoteJid}:`, err);
      }
    }
  });

  // ================= 5. WHATSAPP CALL ALERTS, AUTO-DECLINE & AUTO-REPLY ================= //
  // Baileys can detect calls and reject them, but it cannot carry live audio/video.
  // So the goal here is reliable, de-duplicated alerts + a configurable auto-reply.

  const callReplyCooldown = new Map();   // callerJid -> last auto-reply timestamp
  const notifiedCalls = new Map();       // callId -> { at, status }
  const CALL_NOTICE_TTL_MS = 10 * 60 * 1000;

  const envFlag = (value, fallback) => {
    if (value === undefined || value === null || value === '') return fallback;
    return !/^(0|false|no|off|disabled)$/i.test(String(value).trim());
  };

  const autoDeclineCalls = envFlag(process.env.WA_AUTO_DECLINE_CALLS, true);
  const rawCallReply = process.env.WA_CALL_AUTO_REPLY;
  const callAutoReplyText = rawCallReply === undefined
    ? "Hello! I'm currently unable to take calls. Please send a text or voice note here and I'll reply shortly."
    : String(rawCallReply).trim();
  const callAutoReplyEnabled = callAutoReplyText.length > 0 &&
    !/^(off|none|disabled|false|no|0)$/i.test(callAutoReplyText);
  const callReplyCooldownMs = Math.max(0, Number(process.env.WA_CALL_REPLY_COOLDOWN_MS) || 5 * 60 * 1000);

  const resolveCallerPhone = async (callerJid) => {
    if (!callerJid) return null;
    if (callerJid.endsWith('@s.whatsapp.net')) {
      return callerJid.split('@')[0].split(':')[0] || null;
    }
    if (callerJid.endsWith('@lid')) {
      try {
        const contact = await getContact(callerJid);
        if (contact?.phone_number) {
          const digits = String(contact.phone_number).replace(/[^0-9]/g, '');
          if (digits) return digits;
        }
      } catch (_) {}
    }
    return null;
  };

  // Lets the user continue the conversation from the alert. A personal number
  // cannot be dialled by the bot, but wa.me opens WhatsApp where they can call.
  const buildCallButtons = (phone) => {
    if (!phone) return undefined;
    const rows = [[{ text: '📞 Open in WhatsApp', url: `https://wa.me/${phone}` }]];
    if (callAutoReplyEnabled) {
      rows.push([{
        text: '💬 Reply on WhatsApp',
        url: `https://wa.me/${phone}?text=${encodeURIComponent('Sorry I missed your call — ')}`
      }]);
    }
    return { inline_keyboard: rows };
  };

  sock.ev.on('call', async (calls) => {
    for (const call of calls) {
      if (!call?.id || !call?.from) continue;

      const callerJid = call.from;
      const isVideo = !!call.isVideo;
      const callTypeStr = isVideo ? 'Video Call' : 'Voice Call';
      const status = call.status;

      // Drop stale de-duplication entries.
      const nowMs = Date.now();
      for (const [id, meta] of notifiedCalls) {
        if (nowMs - meta.at > CALL_NOTICE_TTL_MS) notifiedCalls.delete(id);
      }
      const alreadyNotified = notifiedCalls.get(call.id);

      const isOffer = status === 'offer' || status === 'ringing';
      const isMissed = status === 'timeout' || status === 'terminate' || status === 'reject';
      if (!isOffer && !isMissed) continue; // 'accept' is handled on the user's phone

      // Use the existing topic if there is one; do not create topics for random
      // callers just because they rang once.
      const mapping = await getMappingByWaId(callerJid);
      const topicId = mapping?.tg_topic_id || generalTopicId;

      const callerTitle = mapping?.chat_name || (await resolveChatTitle(sock, callerJid));
      const phone = await resolveCallerPhone(callerJid);
      const nowStr = new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });

      if (isOffer) {
        // With auto-decline off, let the user's own devices ring and only report
        // the call if it ends unanswered (handled by the isMissed branch).
        if (!autoDeclineCalls) continue;

        // A call produces several status updates; announce the ring only once.
        if (alreadyNotified) continue;
        notifiedCalls.set(call.id, { at: nowMs, status });

        let declined = false;
        try {
          await sock.rejectCall(call.id, call.from);
          declined = true;
          console.log(`📞 Incoming ${callTypeStr} from ${callerJid} (auto-declined)`);
        } catch (rejErr) {
          console.warn('Could not auto-reject call:', rejErr.message);
        }

        // Throttled auto-reply so a persistent caller is not spammed.
        let sentAutoReply = false;
        if (declined && callAutoReplyEnabled) {
          const lastAutoReply = callReplyCooldown.get(callerJid) || 0;
          if (nowMs - lastAutoReply > callReplyCooldownMs) {
            callReplyCooldown.set(callerJid, nowMs);
            let targetWaJid = callerJid;
            if (targetWaJid.endsWith('@lid') && phone) {
              targetWaJid = `${phone}@s.whatsapp.net`;
            }
            try {
              await sock.sendMessage(targetWaJid, { text: callAutoReplyText });
              sentAutoReply = true;
              console.log(`✉️ Sent call auto-reply to ${targetWaJid}`);
            } catch (replyErr) {
              console.warn('Failed to send call auto-reply on WhatsApp:', replyErr.message);
            }
          }
        }

        const statusLine = declined
          ? '⛔ <b>Auto-declined</b> — this bridge cannot carry live calls.'
          : '🔔 <b>Ringing on your linked WhatsApp devices.</b>';
        const replyNote = sentAutoReply
          ? `\n💬 <i>Auto-replied: “${escapeHtml(callAutoReplyText)}”</i>`
          : '';

        await bot.telegram.sendMessage(
          groupId,
          `📞 <b>Incoming WhatsApp ${callTypeStr}</b>\n` +
          `👤 <b>From:</b> ${escapeHtml(callerTitle)}\n` +
          `🕒 <i>${nowStr}</i>\n\n` +
          `${statusLine}${replyNote}`,
          {
            message_thread_id: topicId,
            parse_mode: 'HTML',
            reply_markup: buildCallButtons(phone)
          }
        ).catch(() => {});
      } else if (isMissed) {
        // If we already announced the ring, the ended-call event is just noise.
        if (alreadyNotified) continue;
        notifiedCalls.set(call.id, { at: nowMs, status });

        console.log(`📵 Missed ${callTypeStr} from ${callerJid}`);
        await bot.telegram.sendMessage(
          groupId,
          `📵 <b>Missed WhatsApp ${callTypeStr}</b>\n` +
          `👤 <b>From:</b> ${escapeHtml(callerTitle)}\n` +
          `🕒 <i>${nowStr}</i>`,
          {
            message_thread_id: topicId,
            parse_mode: 'HTML',
            reply_markup: buildCallButtons(phone)
          }
        ).catch(() => {});
      }
    }
  });

  return sock;
  } finally {
    isInitializingWa = false;
  }
}

function escapeHtml(text) {
  if (!text) return '';
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export async function relinkWhatsApp({ client, sessionId = 'main_wa_session', bot, groupId, generalTopicId = 1 }) {
  const now = Date.now();
  if (isRelinkingWa || (now - lastRelinkTime < 8000)) {
    console.log('⚠️ Relink is already in progress, skipping duplicate call.');
    return;
  }
  isRelinkingWa = true;
  lastRelinkTime = now;

  console.log('🔄 Relinking WhatsApp safely (Telegram topics, mappings, contacts and history are preserved)...');

  // 1. Cancel any pending reconnect timer
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  // 2. Terminate existing socket cleanly
  if (sockInstance) {
    try {
      sockInstance._isClosing = true;
      sockInstance.ev.removeAllListeners();
      sockInstance.end();
    } catch (_) {}
    sockInstance = null;
  }

  if (activeAuthCleanup) {
    try {
      if (typeof activeAuthCleanup.cleanup === 'function') {
        await activeAuthCleanup.cleanup();
      } else if (typeof activeAuthCleanup === 'function') {
        activeAuthCleanup();
      }
    } catch (_) {}
    activeAuthCleanup = null;
  }

  hasAnnouncedConnected = false;
  connectionStatus.connected = false;
  connectionStatus.userJid = null;
  connectionStatus.needsRelink = true;
  connectionStatus.replaced = false;
  latestQrString = null;
  latestQrBuffer = null;
  pendingQrRender = null;
  storageTopicId = null;
  reconnectAttempts = 0;
  await setBadSessionCount(0);

  // 3. Clear ONLY the WhatsApp authentication session.
  // Telegram topics, chat mappings, contacts and message history are kept:
  // after re-linking, messages resume in the exact same topics with no data loss.
  try {
    await client.execute({
      sql: 'DELETE FROM wa_auth_sessions WHERE session_id = ?',
      args: [sessionId]
    });
    console.log('✅ WhatsApp auth session cleared. All Telegram topics, mappings, contacts and history were preserved.');
  } catch (err) {
    console.warn('Error clearing WhatsApp auth session on relink:', err.message);
  }

  // 4. Notify user in Telegram General Topic
  try {
    await retryTelegramCall(async () => {
      await bot.telegram.sendMessage(
        groupId,
        '🔄 <b>WhatsApp Re-link Started (Safe Mode):</b>\n\n' +
        '• Only the WhatsApp login session was reset.\n' +
        '• ✅ All Telegram topics, chats, mappings and message history are preserved.\n' +
        '• Generating a fresh pairing QR code below.\n\n' +
        '📱 Scan the QR code in <b>WhatsApp > Linked Devices</b>.\n' +
        '🌐 <b>Live Web View:</b> https://kezzy.onrender.com/qr',
        getTopicExtra(generalTopicId, { parse_mode: 'HTML' })
      );
    }, 2, 800);
  } catch (err) {
    console.warn('Could not send relink status notice to Telegram:', err.message);
  }

  // 5. Launch a fresh WhatsApp connection (same Telegram hooks, same topics)
  setTimeout(() => {
    isRelinkingWa = false;
    initWhatsApp({ client, sessionId, bot, groupId, generalTopicId })
      .catch(err => console.warn('WhatsApp re-initialization after relink failed:', err.message));
  }, 1500);
}
