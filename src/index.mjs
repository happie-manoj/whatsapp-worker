import http from 'http';
import fs from 'fs';
import path from 'path';
import pino from 'pino';
import QRCode from 'qrcode';
import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import { signWorkerRequest, verifyWorkerRequest } from './security.mjs';

const PORT = Number(process.env.PORT || 3001);
const AUTH_DIR = path.resolve(process.env.AUTH_DIR || './auth_session');
const MAIN_APP_URL = String(process.env.MAIN_APP_URL || '').replace(/\/+$/, '');
const WORKER_SHARED_SECRET = String(process.env.WORKER_SHARED_SECRET || '').trim();
const DEFAULT_HUMAN_PAUSE_MINUTES = Math.max(
  1,
  Number(process.env.HUMAN_PAUSE_MINUTES || 45)
);

const logger = pino({ level: process.env.LOG_LEVEL || 'info' });

fs.mkdirSync(AUTH_DIR, { recursive: true });

const state = {
  status: 'disconnected', // disconnected | connecting | qr_ready | connected
  qrDataUrl: '',
  connectedPhone: '',
  connectedName: '',
  lastError: '',
  startedAt: new Date().toISOString(),
  lastConnectedAt: null,
  pausedChatsCount: 0,
  recentActivity: [],
};

let activeSocket = null;
let reconnectTimer = null;
let isShuttingDown = false;
let humanPauseMinutes = DEFAULT_HUMAN_PAUSE_MINUTES;

// Track bot-sent message IDs so fromMe human replies are distinguished cleanly from bot replies
const botSentIds = new Map();
// Track human takeover pause timestamps per remoteJid
const humanPausedUntil = new Map();
// Debounce rapid bursts per sender
const lastInboundAt = new Map();

function pushActivity(entry) {
  state.recentActivity.unshift({
    at: new Date().toISOString(),
    ...entry,
  });
  if (state.recentActivity.length > 35) {
    state.recentActivity.length = 35;
  }
}

function cleanupMaps() {
  const now = Date.now();
  for (const [id, expiresAt] of botSentIds.entries()) {
    if (expiresAt <= now) botSentIds.delete(id);
  }
  for (const [jid, expiresAt] of humanPausedUntil.entries()) {
    if (expiresAt <= now) humanPausedUntil.delete(jid);
  }
  state.pausedChatsCount = humanPausedUntil.size;
}
setInterval(cleanupMaps, 30 * 1000).unref();

function unwrapMessage(msg) {
  const m = msg?.message;
  if (!m) return null;
  if (m.ephemeralMessage?.message) return unwrapMessage({ message: m.ephemeralMessage.message });
  if (m.viewOnceMessage?.message) return unwrapMessage({ message: m.viewOnceMessage.message });
  if (m.viewOnceMessageV2?.message) return unwrapMessage({ message: m.viewOnceMessageV2.message });
  if (m.viewOnceMessageV2Extension?.message) {
    return unwrapMessage({ message: m.viewOnceMessageV2Extension.message });
  }
  if (m.editedMessage?.message) return unwrapMessage({ message: m.editedMessage.message });
  return m;
}

function extractMessageLocation(msg) {
  const m = unwrapMessage(msg);
  if (!m) return null;
  const loc = m.locationMessage || m.liveLocationMessage;
  if (!loc) return null;
  const lat = Number(loc.degreesLatitude);
  const lng = Number(loc.degreesLongitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return {
    latitude: lat,
    longitude: lng,
    name: String(loc.name || '').trim(),
    address: String(loc.address || '').trim(),
  };
}

function extractMessageText(msg) {
  const m = msg?.message;
  if (!m) return '';
  if (m.conversation) return m.conversation;
  if (m.extendedTextMessage?.text) return m.extendedTextMessage.text;
  if (m.imageMessage?.caption) return m.imageMessage.caption;
  if (m.videoMessage?.caption) return m.videoMessage.caption;
  if (m.buttonsResponseMessage?.selectedDisplayText) {
    return m.buttonsResponseMessage.selectedDisplayText;
  }
  if (m.listResponseMessage?.title) {
    return m.listResponseMessage.title;
  }
  if (m.ephemeralMessage?.message) {
    return extractMessageText({ message: m.ephemeralMessage.message });
  }
  if (m.viewOnceMessage?.message) {
    return extractMessageText({ message: m.viewOnceMessage.message });
  }
  if (m.viewOnceMessageV2?.message) {
    return extractMessageText({ message: m.viewOnceMessageV2.message });
  }
  if (m.viewOnceMessageV2Extension?.message) {
    return extractMessageText({ message: m.viewOnceMessageV2Extension.message });
  }
  if (m.documentWithCaptionMessage?.message) {
    return extractMessageText({ message: m.documentWithCaptionMessage.message });
  }
  if (m.editedMessage?.message) {
    return extractMessageText({ message: m.editedMessage.message });
  }
  return '';
}

function formatToJid(rawPhoneOrJid) {
  const str = String(rawPhoneOrJid || '').trim();
  if (!str) return '';
  if (str.includes('@')) return str;
  const digits = str.replace(/\D/g, '');
  const normalized = digits.length === 10 ? `91${digits}` : digits;
  if (normalized.length < 10) return '';
  return `${normalized}@s.whatsapp.net`;
}

function jidToPhone(jid) {
  return String(jid || '').split('@')[0].split(':')[0].replace(/\D/g, '');
}

async function resolvePhoneForKey(key) {
  const primary = key?.remoteJid || '';
  const alt = key?.remoteJidAlt || '';
  if (alt && !alt.endsWith('@lid')) {
    return jidToPhone(alt);
  }
  if (primary.endsWith('@lid') && activeSocket?.signalRepository?.lidMapping?.getPNForLID) {
    try {
      const pnJid = await activeSocket.signalRepository.lidMapping.getPNForLID(primary);
      if (pnJid) return jidToPhone(pnJid);
    } catch {
      // fallback below
    }
  }
  return jidToPhone(primary);
}

async function loadAttachmentBuffer(attUrl, hintMimetype) {
  const MAX_BYTES = 15 * 1024 * 1024;
  if (attUrl.startsWith('data:')) {
    const match = attUrl.match(/^data:([^;]+);base64,(.+)$/);
    if (!match) {
      throw new Error('Malformed data URL attachment');
    }
    const buffer = Buffer.from(match[2], 'base64');
    if (buffer.length > MAX_BYTES) {
      throw new Error('Attachment exceeds 15 MB limit');
    }
    return {
      buffer,
      mimetype: match[1] || hintMimetype || 'application/octet-stream',
    };
  }

  const res = await fetch(attUrl, { redirect: 'follow' });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching attachment`);
  }
  const arrayBuf = await res.arrayBuffer();
  if (arrayBuf.byteLength > MAX_BYTES) {
    throw new Error('Attachment exceeds 15 MB limit');
  }
  return {
    buffer: Buffer.from(arrayBuf),
    mimetype:
      hintMimetype ||
      res.headers.get('content-type')?.split(';')[0]?.trim() ||
      'application/octet-stream',
  };
}

async function callMainAppIncoming(payload) {
  if (!MAIN_APP_URL) {
    logger.warn('MAIN_APP_URL is not configured; cannot forward incoming chat to AI brain.');
    return null;
  }
  if (!WORKER_SHARED_SECRET) {
    logger.warn('WORKER_SHARED_SECRET is not configured; cannot sign request to main app.');
    return null;
  }

  const rawBody = JSON.stringify(payload);
  const authHeaders = signWorkerRequest(WORKER_SHARED_SECRET, rawBody);

  const res = await fetch(`${MAIN_APP_URL}/api/whatsapp-worker/incoming`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders,
    },
    body: rawBody,
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Main app responded ${res.status}: ${errText}`);
  }
  return res.json();
}

async function handleIncomingMessage(msg) {
  const remoteJid = msg?.key?.remoteJid || '';
  if (
    !remoteJid ||
    remoteJid === 'status@broadcast' ||
    remoteJid.endsWith('@g.us') ||
    remoteJid.endsWith('@newsletter')
  ) {
    return;
  }

  // Ignore old history messages synced on reconnect (handles Long objects in Baileys v7)
  const rawTs = msg.messageTimestamp;
  const msgTsSec = Number(typeof rawTs?.toNumber === 'function' ? rawTs.toNumber() : rawTs || 0);
  if (msgTsSec > 0 && Date.now() / 1000 - msgTsSec > 120) {
    return;
  }

  const msgId = msg?.key?.id || '';
  const rawText = extractMessageText(msg).trim();
  const location = extractMessageLocation(msg);
  const text =
    rawText ||
    (location
      ? `Shared location: ${
          location.name || location.address || `${location.latitude}, ${location.longitude}`
        }`
      : '');
  const phone = await resolvePhoneForKey(msg?.key);

  // Distinguish manual human replies on phone vs our own AI bot messages
  if (msg.key.fromMe) {
    if (msgId && botSentIds.has(msgId)) {
      return;
    }
    const pauseUntil = Date.now() + humanPauseMinutes * 60 * 1000;
    humanPausedUntil.set(remoteJid, pauseUntil);
    state.pausedChatsCount = humanPausedUntil.size;
    pushActivity({
      type: 'human_takeover',
      phone,
      note: `Manual reply detected; AI paused for ${humanPauseMinutes}m`,
    });
    if (text && phone) {
      callMainAppIncoming({
        event: 'manual_reply',
        phone,
        pushName: '',
        messageText: text,
        jid: remoteJid,
      }).catch((err) => {
        pushActivity({ type: 'error', phone, note: `Manual sync error: ${err?.message || 'failed'}` });
      });
    }
    return;
  }

  if (!text) return;

  const pauseExpiry = humanPausedUntil.get(remoteJid) || 0;
  if (pauseExpiry > Date.now()) {
    pushActivity({
      type: 'skipped_human_paused',
      phone,
      text: text.slice(0, 120),
    });
    return;
  }

  // Soft 2-second burst guard per sender
  const prevAt = lastInboundAt.get(remoteJid) || 0;
  if (Date.now() - prevAt < 2000) return;
  lastInboundAt.set(remoteJid, Date.now());

  const pushName = String(msg.pushName || '').trim();

  pushActivity({
    type: 'inbound',
    phone,
    name: pushName || phone,
    text: text.slice(0, 160),
  });

  try {
    const aiResponse = await callMainAppIncoming({
      phone,
      pushName,
      messageText: text,
      jid: remoteJid,
      ...(location ? { location } : {}),
    });

    if (!aiResponse) return;

    if (typeof aiResponse.humanPauseMinutes === 'number' && aiResponse.humanPauseMinutes > 0) {
      humanPauseMinutes = aiResponse.humanPauseMinutes;
    }

    if (aiResponse.pauseForHuman) {
      const pauseUntil = Date.now() + humanPauseMinutes * 60 * 1000;
      humanPausedUntil.set(remoteJid, pauseUntil);
      state.pausedChatsCount = humanPausedUntil.size;
    }

    const replyText = String(aiResponse.replyText || '').trim();
    const attachments = Array.isArray(aiResponse.attachments) ? aiResponse.attachments : [];
    if ((!replyText && attachments.length === 0) || !activeSocket || state.status !== 'connected') {
      return;
    }

    // Natural human-like typing delay (1.4s - 2.3s)
    await activeSocket.sendPresenceUpdate('composing', remoteJid).catch(() => {});
    const delayMs = 1400 + Math.floor(Math.random() * 900);
    await new Promise((r) => setTimeout(r, delayMs));
    await activeSocket.sendPresenceUpdate('paused', remoteJid).catch(() => {});

    if (replyText) {
      const sent = await activeSocket.sendMessage(remoteJid, { text: replyText });
      if (sent?.key?.id) {
        botSentIds.set(sent.key.id, Date.now() + 10 * 60 * 1000);
      }

      pushActivity({
        type: 'bot_reply',
        phone,
        text: replyText.slice(0, 160),
      });
    }

    for (const att of attachments) {
      const attUrl = String(att?.url || '').trim();
      if (!attUrl) continue;
      try {
        const { buffer, mimetype } = await loadAttachmentBuffer(attUrl, att?.mimetype);
        if (!buffer || buffer.length === 0) continue;

        let sentAtt = null;
        if (att?.type === 'image') {
          sentAtt = await activeSocket.sendMessage(remoteJid, {
            image: buffer,
            mimetype: mimetype || 'image/jpeg',
          });
        } else {
          sentAtt = await activeSocket.sendMessage(remoteJid, {
            document: buffer,
            mimetype: mimetype || 'application/pdf',
            fileName: String(att?.fileName || 'Satti-Kulambu-Document.pdf'),
          });
        }

        if (sentAtt?.key?.id) {
          botSentIds.set(sentAtt.key.id, Date.now() + 10 * 60 * 1000);
        }

        pushActivity({
          type: 'bot_attachment',
          phone,
          text: `${att?.type === 'image' ? 'Image' : 'PDF'}: ${att?.fileName || attUrl}`,
        });
      } catch (attErr) {
        pushActivity({
          type: 'error',
          phone,
          text: `Attachment send failed (${att?.fileName || attUrl}): ${attErr?.message || String(attErr)}`,
        });
      }
    }

    if (aiResponse.adminAlert?.to && aiResponse.adminAlert?.text) {
      const adminJid = formatToJid(aiResponse.adminAlert.to);
      if (adminJid && adminJid !== remoteJid && !adminJid.endsWith('@g.us')) {
        try {
          const sentAlert = await activeSocket.sendMessage(adminJid, {
            text: String(aiResponse.adminAlert.text),
          });
          if (sentAlert?.key?.id) {
            botSentIds.set(sentAlert.key.id, Date.now() + 10 * 60 * 1000);
          }
          pushActivity({
            type: 'admin_handover_alert',
            phone,
            note: `Sent handover alert to Admin (${aiResponse.adminAlert.to})`,
          });
        } catch (alertErr) {
          pushActivity({
            type: 'error',
            phone,
            note: `Admin alert failed: ${alertErr?.message || String(alertErr)}`,
          });
        }
      }
    }
  } catch (err) {
    logger.error({ err, phone }, 'Failed handling incoming WhatsApp message');
    state.lastError = err?.message || 'AI reply processing error';
    pushActivity({
      type: 'error',
      phone,
      note: state.lastError.slice(0, 140),
    });
  }
}

async function startWhatsAppSocket() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (activeSocket) {
    try {
      activeSocket.ev.removeAllListeners();
      activeSocket.end(undefined);
    } catch {
      // ignore cleanup error
    }
    activeSocket = null;
  }

  state.status = 'connecting';
  state.lastError = '';

  const { state: authState, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    logger: pino({ level: 'silent' }),
    auth: {
      creds: authState.creds,
      keys: makeCacheableSignalKeyStore(authState.keys, pino({ level: 'silent' })),
    },
    printQRInTerminal: false,
    syncFullHistory: false,
    markOnlineOnConnect: false,
  });

  activeSocket = sock;

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      try {
        state.qrDataUrl = await QRCode.toDataURL(qr, { width: 320, margin: 2 });
        state.status = 'qr_ready';
        state.lastError = '';
        pushActivity({ type: 'qr_ready', note: 'New QR code generated — scan with WhatsApp' });
      } catch (qrErr) {
        logger.error({ qrErr }, 'Failed converting QR to Data URL');
      }
    }

    if (connection === 'open') {
      state.status = 'connected';
      state.qrDataUrl = '';
      state.lastError = '';
      state.lastConnectedAt = new Date().toISOString();
      state.connectedPhone = jidToPhone(sock.user?.id || '');
      state.connectedName = sock.user?.name || '';
      pushActivity({
        type: 'connected',
        phone: state.connectedPhone,
        note: `WhatsApp connected as ${state.connectedName || state.connectedPhone}`,
      });
      logger.info({ phone: state.connectedPhone }, 'WhatsApp worker connected');
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const loggedOut = statusCode === DisconnectReason.loggedOut;
      state.qrDataUrl = '';
      state.connectedPhone = '';
      state.connectedName = '';

      if (loggedOut) {
        state.status = 'disconnected';
        state.lastError = 'Device logged out from phone. Click Connect / Generate QR to relink.';
        pushActivity({ type: 'logged_out', note: state.lastError });
        fs.rmSync(AUTH_DIR, { recursive: true, force: true });
        fs.mkdirSync(AUTH_DIR, { recursive: true });
      } else if (!isShuttingDown) {
        state.status = 'connecting';
        state.lastError = `Connection closed (${statusCode || 'network'}). Reconnecting...`;
        reconnectTimer = setTimeout(() => {
          startWhatsAppSocket().catch((e) => logger.error(e, 'Reconnect failed'));
        }, 4000);
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify' || !Array.isArray(messages)) return;
    for (const msg of messages) {
      await handleIncomingMessage(msg);
    }
  });
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 1024 * 1024) {
        reject(new Error('Request body too large'));
      }
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  const payload = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

const server = http.createServer(async (req, res) => {
  const urlPath = (req.url || '/').split('?')[0];

  // Minimal Railway healthcheck (never returns secrets or QR)
  if (req.method === 'GET' && urlPath === '/health') {
    return sendJson(res, 200, { ok: true, status: state.status });
  }

  let rawBody = '';
  try {
    rawBody = req.method === 'GET' || req.method === 'HEAD' ? '' : await readRawBody(req);
  } catch (err) {
    return sendJson(res, 413, { error: err?.message || 'Payload too large' });
  }

  const auth = verifyWorkerRequest(WORKER_SHARED_SECRET, req.headers, rawBody);
  if (!auth.valid) {
    return sendJson(res, auth.status || 401, { error: auth.error || 'Unauthorized' });
  }

  if (req.method === 'GET' && urlPath === '/status') {
    return sendJson(res, 200, {
      success: true,
      ...state,
      authDir: AUTH_DIR,
      mainAppConfigured: Boolean(MAIN_APP_URL),
      humanPauseMinutes,
    });
  }

  if (req.method === 'POST' && urlPath === '/connect') {
    try {
      await startWhatsAppSocket();
      return sendJson(res, 200, { success: true, status: state.status });
    } catch (err) {
      state.lastError = err?.message || 'Failed to start WhatsApp socket';
      return sendJson(res, 500, { error: state.lastError });
    }
  }

  if (req.method === 'POST' && urlPath === '/disconnect') {
    let body = {};
    try {
      body = rawBody ? JSON.parse(rawBody) : {};
    } catch {
      body = {};
    }
    const logout = Boolean(body.logout);
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    try {
      if (activeSocket) {
        if (logout) {
          await activeSocket.logout().catch(() => {});
        }
        activeSocket.end(undefined);
        activeSocket = null;
      }
      if (logout) {
        fs.rmSync(AUTH_DIR, { recursive: true, force: true });
        fs.mkdirSync(AUTH_DIR, { recursive: true });
      }
    } catch {
      // ignore disconnect errors
    }
    state.status = 'disconnected';
    state.qrDataUrl = '';
    state.connectedPhone = '';
    state.connectedName = '';
    pushActivity({ type: 'disconnected', note: logout ? 'Logged out and cleared session' : 'Socket stopped' });
    return sendJson(res, 200, { success: true, status: state.status });
  }

  if (req.method === 'POST' && urlPath === '/send') {
    let body = {};
    try {
      body = rawBody ? JSON.parse(rawBody) : {};
    } catch {
      return sendJson(res, 400, { error: 'Invalid JSON' });
    }
    const toJid = formatToJid(body.to);
    const text = String(body.text || '').trim();
    if (!toJid || toJid.endsWith('@g.us')) {
      return sendJson(res, 400, { error: 'Valid individual recipient phone number is required.' });
    }
    if (!text) {
      return sendJson(res, 400, { error: 'Message text is required.' });
    }
    if (!activeSocket || state.status !== 'connected') {
      return sendJson(res, 503, { error: 'WhatsApp worker is not connected right now.' });
    }
    try {
      const sent = await activeSocket.sendMessage(toJid, { text });
      if (sent?.key?.id) {
        botSentIds.set(sent.key.id, Date.now() + 10 * 60 * 1000);
      }
      pushActivity({
        type: 'admin_send',
        phone: jidToPhone(toJid),
        text: text.slice(0, 140),
      });
      return sendJson(res, 200, { success: true, messageId: sent?.key?.id || '' });
    } catch (err) {
      return sendJson(res, 500, { error: err?.message || 'Failed sending WhatsApp message' });
    }
  }

  return sendJson(res, 404, { error: 'Not found' });
});

server.listen(PORT, () => {
  logger.info({ port: PORT, authDir: AUTH_DIR }, 'Satti Kulambu WhatsApp Worker listening');
  // Auto-resume existing session if auth creds already exist on Railway Volume
  if (fs.existsSync(path.join(AUTH_DIR, 'creds.json'))) {
    logger.info('Existing WhatsApp auth session detected on disk — auto-connecting...');
    startWhatsAppSocket().catch((err) => {
      logger.error({ err }, 'Failed auto-connecting WhatsApp session');
    });
  }
});

process.on('SIGTERM', () => {
  isShuttingDown = true;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  server.close(() => process.exit(0));
});
