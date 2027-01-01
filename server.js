const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { execFile } = require('child_process');
const { ensureFaithfulAlofokeCopy, sensitiveTopic } = require('./tools/alofoke-copy.js');

const publicDir = path.join(__dirname, 'public');
const dataDir = process.env.DATA_DIR || path.join(__dirname, 'data');
const appBaseUrl = (process.env.APP_BASE_URL || 'https://contentcreator.jfmcss.com').replace(/\/+$/, '');
const clientId = process.env.YOUTUBE_CLIENT_ID || '';
const clientSecret = process.env.YOUTUBE_CLIENT_SECRET || '';
const internalToken = process.env.CONTENTCREATOR_INTERNAL_TOKEN || '';
const tiktokClientKey = process.env.TIKTOK_CLIENT_KEY || '';
const tiktokClientSecret = process.env.TIKTOK_CLIENT_SECRET || '';
const openaiApiKey = process.env.OPENAI_API_KEY || '';
const openaiScriptModel = process.env.OPENAI_SCRIPT_MODEL || 'gpt-5.6-terra';
const minimumNarrationSeconds = 60;
const maximumNarrationSeconds = 95;
const minimumVideoSeconds = 61;
const minimumScriptWords = 165;
const maximumScriptWords = 210;
// Por la red interna de Docker: la URL publica pasa por Cloudflare, que bloquea las llamadas de servidor (403).
const facebookRewardsBaseUrl = (process.env.FACEBOOKREWARDS_BASE_URL || 'http://facebookrewards-app-1:3000').replace(/\/+$/, '');
// facebookrewards descarga el MP4 desde aqui antes de subirlo a Meta.
const facebookVideoBaseUrl = (process.env.FACEBOOK_VIDEO_BASE_URL || 'http://contentcreator-site:3000').replace(/\/+$/, '');
// Semana programada: cada video sale a esta hora local del dia que le toca (Republica Dominicana, UTC-4 todo el ano).
const weekPublishTime = /^\d{2}:\d{2}$/.test(process.env.WEEK_PUBLISH_TIME || '') ? process.env.WEEK_PUBLISH_TIME : '07:00';
const localUtcOffset = /^[+-]\d{2}:\d{2}$/.test(process.env.LOCAL_UTC_OFFSET || '') ? process.env.LOCAL_UTC_OFFSET : '-04:00';
const facebookPublishingEnabled = !['0', 'false', 'off', 'disabled'].includes(
  String(process.env.FACEBOOK_PUBLISHING_ENABLED || 'true').trim().toLowerCase(),
);
const tokenPath = path.join(dataDir, 'youtube-token.json');
const youtubeChannelsDir = path.join(dataDir, 'youtube-channels');
const statePath = path.join(dataDir, 'youtube-oauth-states.json');
const tiktokTokenPath = path.join(dataDir, 'tiktok-token.json');
// Ideas del dia generadas por la IA local (se preparan por adelantado; si falla se usan las listas fijas).
const aiIdeasPath = path.join(dataDir, 'ai-ideas.json');
const ideasProvider = String(process.env.IDEAS_PROVIDER || 'local').trim().toLowerCase();
// Flujo de n8n que reenvia avisos al chat de Telegram (el token del bot solo vive en n8n).
const telegramNotifyUrl = process.env.TELEGRAM_NOTIFY_URL || 'http://n8n:5678/webhook/contentcreator-notify';
const publishLogPath = path.join(dataDir, 'publish-log.json');
const videoPublishLogPath = path.join(dataDir, 'video-publish-log.json');
const contentHistoryPath = path.join(dataDir, 'content-history.json');
const contentItemsPath = path.join(dataDir, 'content-items.json');
const serviceStatusPath = path.join(dataDir, 'service-status.json');
const commandEventsDir = path.join(dataDir, 'command-events');
const generationLocksDir = path.join(dataDir, 'generation-locks');
const blockedTextFragment = ['mone', 'tiz'].join('');

const youtubeChannels = {
  vida_con_dios: {
    label: 'Vida con Dios',
    expectedChannelId: 'UCovpMO9c4wYi-mimH1wP5ow',
    legacyTokenPath: tokenPath,
  },
  fans_peliculas_novelas: {
    label: 'Fans Peliculas y Novelas',
    expectedChannelId: 'UCstUY6maRctellf3dtYcXQg',
  },
};

const defaultYouTubeChannelKey = 'vida_con_dios';

fs.mkdirSync(dataDir, { recursive: true });

const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.txt': 'text/plain; charset=utf-8',
};

function send(res, status, body, type = 'text/plain; charset=utf-8') {
  const buffer = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  res.writeHead(status, {
    'content-type': type,
    'content-length': buffer.length,
    'cache-control': 'no-store',
  });
  res.end(buffer);
}

function json(res, status, body) {
  send(res, status, JSON.stringify(body), 'application/json; charset=utf-8');
}

function redirect(res, location) {
  res.writeHead(302, { location, 'cache-control': 'no-store' });
  res.end();
}

function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2), { mode: 0o600 });
}

function assertAllowedText(...values) {
  for (const value of values.flat(Infinity)) {
    if (normalizeContentKey(value).includes(blockedTextFragment)) {
      const error = new Error('El contenido contiene un termino operativo prohibido.');
      error.code = 'FORBIDDEN_CONTENT_TERM';
      throw error;
    }
  }
}

function contentItemId(prefix) {
  const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
  return `${prefix}-${stamp}-${crypto.randomBytes(3).toString('hex')}`.toUpperCase();
}

function readContentItems() {
  return readJson(contentItemsPath, []);
}

function upsertContentItem(item) {
  const items = readContentItems();
  const index = items.findIndex((candidate) => candidate.contentId === item.contentId);
  const next = {
    ...(index >= 0 ? items[index] : {}),
    ...item,
    updated_at: new Date().toISOString(),
  };
  if (!next.created_at) next.created_at = next.updated_at;
  if (index >= 0) items[index] = next;
  else items.unshift(next);
  writeJson(contentItemsPath, items.slice(0, 1000));
  return next;
}

function findContentItem(contentId) {
  const normalized = String(contentId || '').trim().toUpperCase();
  return readContentItems().find((item) => item.contentId === normalized) || null;
}

function setServiceStatus(service, status, details = {}) {
  const current = readJson(serviceStatusPath, {});
  current[service] = {
    status,
    ...details,
    checked_at: new Date().toISOString(),
  };
  writeJson(serviceStatusPath, current);
}

function contentIdFromCommand(command, prefix = null) {
  const matches = String(command || '').toUpperCase().match(/\b(?:VID|PST)-\d{14}-[A-F0-9]{6}\b/g) || [];
  return matches.find((value) => !prefix || value.startsWith(`${prefix}-`)) || null;
}

function acquireGenerationLock(destinationId, contentKey) {
  fs.mkdirSync(generationLocksDir, { recursive: true });
  const key = crypto.createHash('sha256').update(`${destinationId}:${contentKey}`).digest('hex');
  const file = path.join(generationLocksDir, `${key}.lock`);
  try {
    const existing = fs.statSync(file);
    if (Date.now() - existing.mtimeMs > 30 * 60 * 1000) fs.unlinkSync(file);
  } catch {}
  try {
    const fd = fs.openSync(file, 'wx', 0o600);
    fs.writeFileSync(fd, JSON.stringify({
      destinationId,
      contentKey,
      created_at: new Date().toISOString(),
    }));
    fs.closeSync(fd);
    return file;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const locked = new Error('Este tema ya se esta generando. Espera el preview existente.');
    locked.code = 'GENERATION_IN_PROGRESS';
    throw locked;
  }
}

function releaseGenerationLock(file) {
  if (!file) return;
  try {
    fs.unlinkSync(file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function runCommand(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { ...options, maxBuffer: 20 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

function readRequestBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Request body is too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJsonBody(req) {
  const raw = await readRequestBody(req);
  if (!raw.trim()) return {};
  return JSON.parse(raw);
}

function resolveYouTubeChannelKey(value) {
  const key = String(value || defaultYouTubeChannelKey)
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return youtubeChannels[key] ? key : defaultYouTubeChannelKey;
}

function youtubeTokenPathForChannel(channelKey = defaultYouTubeChannelKey) {
  const key = resolveYouTubeChannelKey(channelKey);
  const config = youtubeChannels[key];
  return config.legacyTokenPath || path.join(youtubeChannelsDir, `${key}.json`);
}

function readYouTubeToken(channelKey = defaultYouTubeChannelKey) {
  return readJson(youtubeTokenPathForChannel(channelKey));
}

function writeYouTubeToken(channelKey, token) {
  writeJson(youtubeTokenPathForChannel(channelKey), token);
}

function saveOAuthState(state, channelKey = defaultYouTubeChannelKey) {
  const now = Date.now();
  const states = readJson(statePath, {});
  for (const [key, value] of Object.entries(states)) {
    if (!value?.created_at || now - value.created_at > 30 * 60 * 1000) {
      delete states[key];
    }
  }
  states[state] = { created_at: now, channel_key: resolveYouTubeChannelKey(channelKey) };
  writeJson(statePath, states);
}

function consumeOAuthState(state) {
  const now = Date.now();
  const states = readJson(statePath, {});
  const entry = states[state];
  if (!entry?.created_at || now - entry.created_at > 30 * 60 * 1000) {
    return null;
  }
  delete states[state];
  writeJson(statePath, states);
  return entry;
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function dateDaysAgo(days) {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() - days);
  return date.toISOString().slice(0, 10);
}

async function exchangeCode(code) {
  const body = new URLSearchParams({
    code,
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: `${appBaseUrl}/youtube/callback`,
    grant_type: 'authorization_code',
  });
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
  });
  const payload = await response.json();
  if (!response.ok) {
    throw new Error(payload.error_description || payload.error || 'Google token exchange failed');
  }
  return payload;
}

async function refreshAccessToken(stored, savePath = tokenPath) {
  if (!stored?.refresh_token) {
    throw new Error('YouTube is not connected');
  }
  if (stored.access_token && stored.expires_at && Date.now() < stored.expires_at - 60_000) {
    return stored;
  }
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: stored.refresh_token,
    grant_type: 'refresh_token',
  });
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
  });
  const payload = await response.json();
  if (!response.ok) {
    if (payload.error === 'invalid_grant') {
      const channelKey = Object.keys(youtubeChannels).find((key) => youtubeTokenPathForChannel(key) === savePath)
        || defaultYouTubeChannelKey;
      const error = new Error(`El permiso de YouTube para ${youtubeChannels[channelKey].label} vencio o fue revocado. Reconecta el canal.`);
      error.code = 'YOUTUBE_RECONNECT_REQUIRED';
      error.channelKey = channelKey;
      error.reconnect_url = `${appBaseUrl}/youtube/start?channel=${channelKey}`;
      throw error;
    }
    throw new Error(payload.error_description || payload.error || 'Google token refresh failed');
  }
  const next = {
    ...stored,
    ...payload,
    refresh_token: stored.refresh_token,
    expires_at: Date.now() + (payload.expires_in || 3600) * 1000,
    updated_at: new Date().toISOString(),
  };
  writeJson(savePath, next);
  return next;
}

// --- TikTok: el video se envia a la bandeja (inbox) de la cuenta; el usuario lo publica desde la app.
// La publicacion directa en publico exige auditoria, y TikTok no la aprueba para herramientas de uso propio.
const tiktokRedirectUri = `${appBaseUrl}/tiktok-callback`;

async function tiktokTokenRequest(params) {
  const response = await fetch('https://open.tiktokapis.com/v2/oauth/token/', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_key: tiktokClientKey, client_secret: tiktokClientSecret, ...params }),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.error) {
    const error = new Error(payload.error_description || payload.error || `TikTok token HTTP ${response.status}`);
    error.code = payload.error === 'invalid_grant' ? 'TIKTOK_RECONNECT_REQUIRED' : 'TIKTOK_TOKEN_FAILED';
    throw error;
  }
  const now = Date.now();
  return {
    ...payload,
    expires_at: now + (payload.expires_in || 86400) * 1000,
    refresh_expires_at: now + (payload.refresh_expires_in || 365 * 86400) * 1000,
    updated_at: new Date(now).toISOString(),
  };
}

async function tiktokAccessToken() {
  const stored = readJson(tiktokTokenPath, null);
  if (!stored?.refresh_token) {
    const error = new Error('TikTok no esta conectado.');
    error.code = 'TIKTOK_NOT_CONNECTED';
    throw error;
  }
  if (stored.access_token && Date.now() < stored.expires_at - 5 * 60_000) return stored;
  try {
    const next = { ...stored, ...(await tiktokTokenRequest({ grant_type: 'refresh_token', refresh_token: stored.refresh_token })) };
    writeJson(tiktokTokenPath, next);
    return next;
  } catch (error) {
    if (error.code === 'TIKTOK_RECONNECT_REQUIRED') error.message = 'El permiso de TikTok vencio o fue revocado. Reconecta TikTok en Studio → Canales.';
    throw error;
  }
}

async function tiktokApi(pathname, accessToken, body) {
  const response = await fetch(`https://open.tiktokapis.com${pathname}`, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${accessToken}`, ...(body ? { 'content-type': 'application/json; charset=UTF-8' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || (payload.error?.code && payload.error.code !== 'ok')) {
    const error = new Error(`TikTok: ${payload.error?.message || payload.error?.code || `HTTP ${response.status}`}`);
    error.code = payload.error?.code || 'TIKTOK_API_FAILED';
    throw error;
  }
  return payload.data || {};
}

// Sube el MP4 local (FILE_UPLOAD; no requiere verificar dominio) a la bandeja de TikTok.
async function sendVideoToTikTokInbox(filePath) {
  const token = await tiktokAccessToken();
  const size = fs.statSync(filePath).size;
  // TikTok: un solo trozo si pesa hasta 64 MB; si no, trozos de 10 MB (el ultimo absorbe el resto).
  const chunkSize = size <= 64 * 1024 * 1024 ? size : 10 * 1024 * 1024;
  const totalChunks = Math.max(1, Math.floor(size / chunkSize));
  const init = await tiktokApi('/v2/post/publish/inbox/video/init/', token.access_token, {
    source_info: { source: 'FILE_UPLOAD', video_size: size, chunk_size: chunkSize, total_chunk_count: totalChunks },
  });
  const file = fs.readFileSync(filePath);
  for (let index = 0; index < totalChunks; index += 1) {
    const start = index * chunkSize;
    const end = index === totalChunks - 1 ? size - 1 : start + chunkSize - 1;
    const response = await fetch(init.upload_url, {
      method: 'PUT',
      headers: { 'content-type': 'video/mp4', 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': String(end - start + 1) },
      body: file.subarray(start, end + 1),
    });
    if (!response.ok) throw new Error(`TikTok: la subida del video fallo (HTTP ${response.status}).`);
  }
  return { ok: true, mode: 'inbox', publish_id: init.publish_id, account: token.display_name || null, sent_at: new Date().toISOString(), reason: 'Enviado a tu bandeja de TikTok: abre la notificacion en la app y pulsa Publicar.' };
}

// Texto listo para pegar en TikTok: la API de bandeja no acepta titulo ni hashtags.
function tiktokCaptionFor(video) {
  const base = video.destinationId === 'religioso'
    ? ['fe', 'dios', 'oracion', 'cristianos', 'jesus', 'biblia', 'reflexion', 'parati']
    : ['peliculas', 'series', 'novelas', 'recomendaciones', 'cine', 'parati'];
  const topic = significantTopicWords(video.idea || video.title || '').filter((word) => word.length >= 6 && !base.includes(word)).slice(0, 2);
  const hook = String(video.hook || '').trim();
  const bible = video.bible_reference ? ` (${video.bible_reference})` : '';
  return [
    String(video.title || video.idea || '').trim(),
    hook ? `${hook}${bible}` : '',
    [...topic, ...base].map((tag) => `#${tag}`).join(' '),
  ].filter(Boolean).join('\n\n').slice(0, 2200);
}

async function notifyTelegram(html) {
  try {
    const response = await fetch(telegramNotifyUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-internal-token': internalToken },
      body: JSON.stringify({ text: html }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return true;
  } catch (error) {
    console.warn(`[telegram] no pude enviar el aviso: ${error.message}`);
    return false;
  }
}

function tiktokTelegramMessage(video, result) {
  const caption = escapeHtml(tiktokCaptionFor(video));
  const title = escapeHtml(video.title || video.idea || video.contentId);
  const head = result.ok
    ? `📲 <b>TikTok:</b> "${title}" ya está en tu bandeja.\nToca el texto para copiarlo, abre la notificación en TikTok, pégalo y pulsa Publicar:`
    : `⚠️ <b>TikTok:</b> no pude enviar "${title}" a tu bandeja (${escapeHtml(result.error || result.reason || 'sin detalle')}).\nSúbelo a mano desde el Studio y pega este texto:`;
  return `${head}\n\n<pre>${caption}</pre>`;
}

async function sendGeneratedVideoToTikTok(video) {
  const result = await sendGeneratedVideoToTikTokInbox(video);
  if (video.destinationId === 'religioso') await notifyTelegram(tiktokTelegramMessage(video, result));
  return result;
}

async function sendGeneratedVideoToTikTokInbox(video) {
  if (video.destinationId !== 'religioso') return { skipped: true, reason: 'Este destino no tiene cuenta TikTok configurada.' };
  if (!tiktokClientKey || !readJson(tiktokTokenPath, null)?.refresh_token) {
    return { manual_required: true, reason: 'TikTok no esta conectado; usa el MP4 para carga manual.' };
  }
  const filePath = path.join(dataDir, 'generated-videos', path.basename(video.fileName || ''));
  if (!fs.existsSync(filePath)) return { ok: false, error: 'El MP4 ya no existe en el servidor.', reason: 'El MP4 ya no existe en el servidor.' };
  try {
    return await sendVideoToTikTokInbox(filePath);
  } catch (error) {
    return { ok: false, error: error.message, code: error.code || 'TIKTOK_UPLOAD_FAILED', manual_required: true, reason: `No se pudo enviar a TikTok (${error.message}); usa el MP4 para carga manual.` };
  }
}

async function tiktokStudioStatus() {
  const base = { connectUrl: '/tiktok/start', destinations: ['Vida con Dios'] };
  if (!tiktokClientKey || !tiktokClientSecret) {
    return { ...base, status: 'disconnected', configured: false, message: 'Falta TIKTOK_CLIENT_KEY / TIKTOK_CLIENT_SECRET en el .env. Mientras tanto, se sube a mano.' };
  }
  const stored = readJson(tiktokTokenPath, null);
  if (!stored?.refresh_token) {
    return { ...base, status: 'disconnected', configured: true, message: 'Sin conectar: se sube a mano (descarga el MP4 y copia el texto).' };
  }
  try {
    const token = await tiktokAccessToken();
    return { ...base, status: 'ok', configured: true, account: token.display_name || null, message: `Conectado${token.display_name ? ` como ${token.display_name}` : ''}. Al aprobar, el video llega a tu bandeja de TikTok: toca la notificacion y pulsa Publicar.` };
  } catch (error) {
    return { ...base, status: error.code === 'TIKTOK_RECONNECT_REQUIRED' ? 'expired' : 'error', configured: true, message: error.message };
  }
}

async function googleGet(url, accessToken) {
  const response = await fetch(url, {
    headers: { authorization: `Bearer ${accessToken}` },
  });
  const payload = await response.json();
  if (!response.ok) {
    throw new Error(payload.error?.message || payload.error || `Google request failed: ${response.status}`);
  }
  return payload;
}

function appendPublishLog(entry) {
  const log = readJson(publishLogPath, []);
  log.unshift({
    ...entry,
    created_at: new Date().toISOString(),
  });
  writeJson(publishLogPath, log.slice(0, 100));
}

function appendVideoPublishLog(entry) {
  const log = readJson(videoPublishLogPath, []);
  log.unshift({
    ...entry,
    created_at: new Date().toISOString(),
  });
  writeJson(videoPublishLogPath, log.slice(0, 100));
}

function commandEventKey(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120);
}

function commandDuplicateResult(event, reason) {
  const result = event?.result || {};
  if (result.ok === false) {
    return {
      ...result,
      duplicate: true,
      telegram: {
        send_video: false,
        reason: reason || 'Comando duplicado de Telegram; el intento original fallo y no se reenvia video.',
      },
    };
  }
  return {
    ok: true,
    duplicate: true,
    mode: result.mode ? `duplicate_${result.mode}` : 'duplicate_in_progress',
    video: result.video || {},
    facebook: result.facebook || { skipped: true, reason: 'Comando duplicado; no se repite publicacion.' },
    youtube: result.youtube || { skipped: true, reason: 'Comando duplicado; no se repite publicacion.' },
    telegram: {
      send_video: false,
      reason: reason || 'Comando duplicado de Telegram; no se reenvia el video.',
    },
    tiktok: result.tiktok || {
      manual_required: true,
      reason: 'MP4 manual por Telegram; no se reenvia por duplicado.',
    },
  };
}

function genericCommandDuplicateResult(event, reason) {
  return {
    ...(event?.result || { ok: true }),
    duplicate: true,
    suppress_message: true,
    duplicate_reason: reason || 'Comando duplicado; no se repite la accion.',
  };
}

function beginCommandEvent(requestId, payload = {}) {
  const key = commandEventKey(requestId);
  if (!key) return { key: null, isNew: true };
  fs.mkdirSync(commandEventsDir, { recursive: true });
  const file = path.join(commandEventsDir, `${key}.json`);
  try {
    const fd = fs.openSync(file, 'wx', 0o600);
    fs.writeFileSync(fd, JSON.stringify({
      key,
      status: 'in_progress',
      payload,
      created_at: new Date().toISOString(),
    }, null, 2));
    fs.closeSync(fd);
    return { key, file, isNew: true };
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return {
      key,
      file,
      isNew: false,
      existing: readJson(file, {}),
    };
  }
}

function completeCommandEvent(event, result) {
  if (!event?.file) return;
  writeJson(event.file, {
    ...(readJson(event.file, {}) || {}),
    status: 'completed',
    completed_at: new Date().toISOString(),
    result,
  });
}

function normalizeContentKey(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function wordCount(value) {
  return String(value || '').trim().split(/\s+/).filter(Boolean).length;
}

function significantTopicWords(value) {
  const stopWords = new Set([
    'a', 'al', 'algo', 'como', 'con', 'cuando', 'de', 'del', 'desde', 'el', 'en', 'es', 'esta',
    'este', 'estos', 'hay', 'la', 'las', 'lo', 'los', 'mas', 'mi', 'no', 'o', 'para', 'por', 'que',
    'se', 'sin', 'sobre', 'su', 'te', 'tu', 'un', 'una', 'y', 'ya',
  ]);
  return [...new Set(normalizeContentKey(value).split(/\s+/).filter((word) => word.length >= 4 && !stopWords.has(word)))];
}

function textShingles(value, size = 3) {
  const words = normalizeContentKey(value).split(/\s+/).filter(Boolean);
  const shingles = new Set();
  for (let index = 0; index <= words.length - size; index += 1) {
    shingles.add(words.slice(index, index + size).join(' '));
  }
  return shingles;
}

function scriptSimilarity(left, right) {
  const leftSet = textShingles(left);
  const rightSet = textShingles(right);
  if (!leftSet.size || !rightSet.size) return 0;
  let intersection = 0;
  for (const value of leftSet) if (rightSet.has(value)) intersection += 1;
  return intersection / (leftSet.size + rightSet.size - intersection);
}

function readContentHistory() {
  return readJson(contentHistoryPath, []);
}

function appendContentHistory(entry) {
  const history = readContentHistory();
  history.unshift({
    ...entry,
    contentKey: entry.contentKey || normalizeContentKey(entry.idea || entry.title),
    created_at: new Date().toISOString(),
  });
  writeJson(contentHistoryPath, history.slice(0, 500));
}

function recentContentKeys(destinationId, days = 30, beforeTime = Date.now()) {
  const cutoff = beforeTime - days * 24 * 60 * 60 * 1000;
  const keys = new Set();
  for (const item of readContentHistory()) {
    if (destinationId && item.destinationId !== destinationId) continue;
    const created = Date.parse(item.created_at || item.generated_at || '');
    if (Number.isFinite(created) && created < cutoff) continue;
    if (Number.isFinite(created) && created >= beforeTime) continue;
    if (item.contentKey) keys.add(item.contentKey);
    if (item.idea) keys.add(normalizeContentKey(item.idea));
    if (item.title) keys.add(normalizeContentKey(item.title));
  }
  return keys;
}

function pickDailyIdeas(destinationId, items, count = 3, referenceDate = Date.now()) {
  const referenceTime = new Date(referenceDate).getTime();
  if (!Number.isFinite(referenceTime)) throw new Error('Fecha de plan invalida.');
  const dayIndex = Math.floor(referenceTime / 86_400_000);
  const planDayStart = dayIndex * 86_400_000;
  if (ideasProvider === 'local') {
    const cached = readJson(aiIdeasPath, {})[new Date(planDayStart).toISOString().slice(0, 10)]?.[destinationId];
    if (Array.isArray(cached) && cached.length >= count) return cached.slice(0, count);
  }
  const recent = recentContentKeys(destinationId, 7, planDayStart);
  const ordered = items.map((item, index) => items[((dayIndex * count) + index) % items.length]);
  const fresh = ordered.filter((item) => !recent.has(normalizeContentKey(item)));
  const selected = fresh.filter((item, index, all) => all.indexOf(item) === index).slice(0, count);
  if (selected.length < count) {
    const error = new Error(`No hay ${count} temas nuevos disponibles para ${destinationId} sin repetir los ultimos 7 dias.`);
    error.code = 'INSUFFICIENT_UNIQUE_TOPICS';
    throw error;
  }
  return selected;
}

function generatedVideoCandidates(destinationId) {
  const generatedDir = path.join(dataDir, 'generated-videos');
  if (!fs.existsSync(generatedDir)) return [];
  return fs.readdirSync(generatedDir)
    .filter((name) => name.includes(`-${destinationId}-`))
    .map((name) => {
      const dir = path.join(generatedDir, name);
      const metadataPath = path.join(dir, 'metadata.json');
      const filePath = path.join(generatedDir, `${name}.mp4`);
      if (!fs.existsSync(metadataPath) || !fs.existsSync(filePath)) return null;
      return {
        dir,
        metadataPath,
        filePath,
        metadata: readJson(metadataPath, {}),
        mtimeMs: fs.statSync(filePath).mtimeMs,
      };
    })
    .filter(Boolean)
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function isReviewableVideoCandidate(item) {
  return Boolean(
    item?.metadata?.quality?.passed === true
    && /^VID-\d{14}-[A-F0-9]{6}$/.test(String(item.metadata?.contentId || '')),
  );
}

function isRejectedVideoCandidate(item) {
  const contentId = item?.metadata?.contentId;
  return Boolean(
    item?.metadata?.rejected_at
    || item?.metadata?.telegram_send_allowed === false
    || (contentId && findContentItem(contentId)?.status === 'rejected'),
  );
}

function pendingPreviewForIdea(destinationId, ideaIndex) {
  return generatedVideoCandidates(destinationId)
    .find((item) => (
      isReviewableVideoCandidate(item)
      && Number(item.metadata?.ideaIndex) === Number(ideaIndex)
      && !item.metadata?.published_at
      && !isRejectedVideoCandidate(item)
    ));
}

function pendingPreviewForContentKey(destinationId, contentKey) {
  return generatedVideoCandidates(destinationId)
    .find((item) => (
      isReviewableVideoCandidate(item)
      && item.metadata?.contentKey === contentKey
      && !item.metadata?.published_at
      && !isRejectedVideoCandidate(item)
    ));
}

function generatedVideoForContentId(contentId) {
  return [...Object.keys(facebookDestinations), 'alofoke']
    .flatMap((destinationId) => generatedVideoCandidates(destinationId))
    .find((item) => item.metadata?.contentId === contentId) || null;
}

function generatedVideoForFileName(fileName) {
  return [...Object.keys(facebookDestinations), 'alofoke']
    .flatMap((destinationId) => generatedVideoCandidates(destinationId))
    .find((item) => item.metadata?.fileName === fileName) || null;
}

function requireYouTubeUploadScope(token) {
  const scopes = String(token?.scope || '').split(/\s+/);
  if (!scopes.includes('https://www.googleapis.com/auth/youtube.upload')) {
    const error = new Error('YouTube must be reconnected with youtube.upload before automatic publishing');
    error.code = 'YOUTUBE_UPLOAD_SCOPE_MISSING';
    error.reconnect_url = `${appBaseUrl}/youtube/start`;
    throw error;
  }
}

async function uploadYouTubeVideo({ fileName, title, description, privacyStatus = 'private', tags = [], channelKey = defaultYouTubeChannelKey, publishAt = null }) {
  const key = resolveYouTubeChannelKey(channelKey);
  const tokenPathForUpload = youtubeTokenPathForChannel(key);
  const token = await refreshAccessToken(readJson(tokenPathForUpload), tokenPathForUpload);
  requireYouTubeUploadScope(token);

  const safeName = path.basename(fileName || 'video-001-cuando-dios-esta-en-silencio-v4.mp4');
  const candidates = [
    path.join(dataDir, 'video-001', 'output', safeName),
    path.join(dataDir, 'generated-videos', safeName),
  ];
  const videoDirs = fs.existsSync(dataDir)
    ? fs.readdirSync(dataDir).filter((name) => /^video-/.test(name))
    : [];
  for (const dir of videoDirs) {
    candidates.push(path.join(dataDir, dir, 'output', safeName));
  }
  const file = candidates.find((candidate) => fs.existsSync(candidate));
  if (!file) {
    throw new Error(`Video file not found: ${safeName}`);
  }

  const body = fs.readFileSync(file);
  const metadata = {
    snippet: {
      title: title || 'Cuando Dios esta en silencio',
      description: description || 'Cuando sientes que Dios esta en silencio, tal vez no estas abandonado: estas siendo preparado. Salmo 46:10.\n\n#Fe #Dios #Oracion #Devocional #Cristianos #Shorts',
      categoryId: '22',
      tags,
    },
    status: {
      // Con publishAt YouTube exige "private" y lo hace publico solo a esa hora, aunque este PC este apagado.
      privacyStatus: publishAt ? 'private' : privacyStatus,
      ...(publishAt ? { publishAt } : {}),
      selfDeclaredMadeForKids: false,
    },
  };

  const init = await fetch('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token.access_token}`,
      'content-type': 'application/json; charset=UTF-8',
      'x-upload-content-length': String(body.length),
      'x-upload-content-type': 'video/mp4',
    },
    body: JSON.stringify(metadata),
  });
  if (!init.ok) {
    let details = '';
    try {
      details = JSON.stringify(await init.json());
    } catch {
      details = await init.text();
    }
    throw new Error(`YouTube upload init failed: ${init.status} ${details}`);
  }
  const uploadUrl = init.headers.get('location');
  if (!uploadUrl) {
    throw new Error('YouTube upload init did not return an upload URL');
  }

  const upload = await fetch(uploadUrl, {
    method: 'PUT',
    headers: {
      'content-type': 'video/mp4',
      'content-length': String(body.length),
    },
    body,
  });
  const payload = await upload.json();
  if (!upload.ok) {
    throw new Error(`YouTube upload failed: ${upload.status} ${JSON.stringify(payload)}`);
  }

  const result = {
    ok: true,
    platform: 'youtube',
    video_id: payload.id,
    url: payload.id ? `https://www.youtube.com/watch?v=${payload.id}` : null,
    privacyStatus: publishAt ? 'public' : privacyStatus,
    publishAt,
    title: metadata.snippet.title,
    fileName: safeName,
    channelKey: key,
    channelLabel: youtubeChannels[key].label,
  };
  appendPublishLog(result);
  return result;
}

function secondsToAssTime(seconds) {
  const centiseconds = Math.max(0, Math.round(seconds * 100));
  const cs = centiseconds % 100;
  const totalSeconds = Math.floor(centiseconds / 100);
  const s = totalSeconds % 60;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const m = totalMinutes % 60;
  const h = Math.floor(totalMinutes / 60);
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function polishSpanishText(value) {
  return String(value)
    .replace(/\btecnologia\b/gi, 'tecnología')
    .replace(/\baccion\b/gi, 'acción')
    .replace(/\bpequena\b/gi, 'pequeña')
    .replace(/\bdia\b/gi, 'día')
    .replace(/\brapido\b/gi, 'rápido')
    .replace(/\butil\b/gi, 'útil')
    .replace(/\batencion\b/gi, 'atención')
    .replace(/\btambien\b/gi, 'también')
    .replace(/\bllego\b/gi, 'llegó')
    .replace(/\btomala\b/gi, 'tómala')
    .replace(/\bmas\b/gi, 'más')
    .replace(/\bcorazon\b/gi, 'corazón')
    .replace(/\boracion\b/gi, 'oración')
    .replace(/\bsabiduria\b/gi, 'sabiduría')
    .replace(/\bconviertela\b/gi, 'conviértela')
    .replace(/\bgano\b/gi, 'ganó')
    .replace(/\bcompartelo\b/gi, 'compártelo')
    .replace(/\bsabias\b/gi, 'sabías')
    .replace(/\banimo\b/gi, 'ánimo');
}

function wrapSubtitle(text, maxLen = 24) {
  const words = String(text).split(/\s+/).filter(Boolean);
  if (words.join(' ').length <= maxLen) return words.join(' ');
  let best = [words.join(' '), ''];
  let bestDifference = Number.POSITIVE_INFINITY;
  for (let index = 1; index < words.length; index += 1) {
    const first = words.slice(0, index).join(' ');
    const second = words.slice(index).join(' ');
    const difference = Math.abs(first.length - second.length);
    if (difference < bestDifference) {
      best = [first, second];
      bestDifference = difference;
    }
  }
  return best.filter(Boolean).join('\\N');
}

function wrapPlainLines(text, maxLen = 28, maxLines = 3) {
  const words = String(text).split(/\s+/).filter(Boolean);
  const lines = [];
  let current = '';
  for (const word of words) {
    const next = current ? `${current} ${word}` : word;
    if (next.length > maxLen && current) {
      lines.push(current);
      current = word;
    } else {
      current = next;
    }
  }
  if (current) lines.push(current);
  return lines.slice(0, maxLines);
}

function splitScriptForSubtitles(script) {
  const sentences = String(script)
    .split(/(?<=[.!?])\s+/)
    .map((line) => line.trim())
    .filter(Boolean);
  const chunks = [];
  for (const sentence of sentences) {
    const words = sentence.split(/\s+/).filter(Boolean);
    let current = [];
    for (const word of words) {
      const candidate = [...current, word].join(' ');
      if (current.length && (candidate.length > 44 || current.length >= 7)) {
        chunks.push(current.join(' '));
        current = [word];
      } else {
        current.push(word);
      }
    }
    if (current.length) chunks.push(current.join(' '));
  }
  return chunks;
}

function ffmpegPath(file) {
  return String(file).replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
}

function ffmpegText(value) {
  return String(value)
    .replace(/\\/g, ' ')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'")
    .replace(/\n/g, ' ');
}

function buildVisualPrompts(destination, idea, variationSeed = '') {
  const variation = crypto.createHash('sha1')
    .update(`${destination.id}:${idea}:${variationSeed || new Date().toISOString()}`)
    .digest('hex')
    .slice(0, 8);
  const base = `Vertical 1024x1536 cinematic realistic B-roll frame for social media, natural camera imperfections, layered foreground and background, real-world lighting, clean composition, no text, no logos, no watermark, no readable screens, no recognizable public figures or copyrighted characters, people only distant or silhouetted, leave clear lower center space for subtitles. Topic: ${idea}. Visual variation key ${variation}.`;
  if (destination.id === 'religioso') {
    return [
      `${base} Quiet bedroom before dawn, soft blue window light and an unmade bed, intimate reflective mood, realistic Latin American home.`,
      `${base} Rain moving across a nighttime window, warm lamp and closed journal in foreground, peaceful contrast between anxiety and calm.`,
      `${base} Open Bible and simple notebook beside a ceramic cup, warm practical light, shallow depth of field, respectful devotional atmosphere.`,
      `${base} Wide sunrise landscape with one distant contemplative silhouette, hopeful natural light, realistic and restrained, no fantasy effects.`,
    ];
  }
  if (destination.id === 'esferaclick') {
    return [
      `${base} Modern smartphone lying on a clean desk with blurred app shapes, productivity lifestyle mood, teal and yellow accents, realistic photo, no fake UI.`,
      `${base} Everyday workspace with phone, notebook, coffee, and keys arranged naturally, practical lifestyle technology scene, natural window light, modern Latin American urban feel.`,
      `${base} Close-up of a smartphone edge and notification blur on a desk, dynamic lifestyle tech composition, crisp realistic details, bright modern color palette.`,
    ];
  }
  if (destination.id === 'tecnolatino') {
    return [
      `${base} Modern laptop and smartphone setup, technology tips mood, blue and green accents, realistic editorial photo.`,
      `${base} Cyber hygiene and useful app settings concept, clean device screen glow, no readable UI text, modern desk.`,
      `${base} Latin American tech creator workspace, practical tools, organized cables, professional but approachable.`,
    ];
  }
  if (destination.id === 'gamergadget') {
    return [
      `${base} Gaming desk setup with keyboard, controller, and monitor glow, energetic but clean, cyan and violet accents.`,
      `${base} Close-up of gaming peripherals on a tidy setup, premium gadget review mood, realistic texture and lighting.`,
      `${base} Comfortable gaming station, ergonomic chair and controller, modern room, cinematic vertical framing.`,
    ];
  }
  if (destination.id === 'fanspeliculas') {
    return [
      `${base} Lush coffee plantation at golden hour with two distant fictional silhouettes, romantic drama atmosphere, entirely original composition.`,
      `${base} Tense fictional heist-planning table with an abstract city map, photographs turned face down and a ticking clock, no masks or recognizable franchise symbols.`,
      `${base} Moody apartment corridor on a rainy night, a half-open door and reflected red light, psychological mystery atmosphere, no violence.`,
      `${base} Elegant home cinema corner with popcorn, notebook and remote in foreground, colorful screen glow without visible content, premium entertainment editorial photo.`,
    ];
  }
  return [
    `${base} Interesting everyday curiosity scene, phone and notebook, bold lifestyle editorial composition, red and blue accents.`,
    `${base} Person discovering a useful fact on a phone, clean realistic scene, bright modern look, no text.`,
    `${base} Social media curiosity visual, modern urban lifestyle detail, dynamic vertical frame, crisp and colorful.`,
  ];
}

function displayBrandForDestination(destination) {
  const brands = {
    religioso: 'Vida con Dios',
    esferaclick: 'EsferaClick.com',
    tecnolatino: 'Tecno-Latino',
    gamergadget: 'Gamer Gadget RD',
    infoboy27: 'Infoboy27',
    fanspeliculas: 'Fans Peliculas y Novelas',
  };
  return brands[destination.id] || destination.destination;
}

function recentVideoScripts(destinationId, limit = 8) {
  return generatedVideoCandidates(destinationId)
    .filter((item) => !item.metadata?.compilation)
    .map((item) => item.metadata?.script)
    .filter(Boolean)
    .slice(0, limit);
}

function scriptQualityReport(script, destination, idea, recentScripts = []) {
  const normalized = normalizeContentKey(script);
  const referenceText = String(script || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const words = wordCount(script);
  const topicWords = significantTopicWords(idea);
  // Por raiz: "villano" cuenta para "villanos" e "inolvidable" para "inolvidables".
  const mentionedTopicWords = topicWords.filter((word) => normalized.includes(word.slice(0, Math.max(4, word.length - 2))));
  const requiredTopicWords = Math.min(topicWords.length, Math.max(1, Math.ceil(topicWords.length * 0.4)));
  const sentences = String(script).split(/(?<=[.!?])\s+/).map(normalizeContentKey).filter(Boolean);
  const repeatedSentences = sentences.length - new Set(sentences).size;
  const similarities = recentScripts.map((recent) => scriptSimilarity(script, recent));
  const maximumSimilarity = similarities.length ? Math.max(...similarities) : 0;
  const legacyPhrases = [
    'no necesitas fingir que todo esta bien para acercarte a dios',
    'la fe no elimina cada proceso de inmediato',
    'vamos a comentarlo sin spoilers innecesarios y con recomendaciones concretas',
  ];
  const problems = [];
  const format = videoFormatFor(destination.id);
  if (words < format.minWords - 10) problems.push(`solo tiene ${words} palabras; necesita al menos ${format.minWords}`);
  if (words > format.maxWords + Math.round(format.maxWords * 0.25)) problems.push(`tiene ${words} palabras; el maximo es ${format.maxWords}`);
  if (mentionedTopicWords.length < requiredTopicWords) problems.push('no desarrolla de forma suficientemente concreta el tema solicitado');
  if (repeatedSentences > 0) problems.push('repite oraciones dentro del mismo guion');
  if (maximumSimilarity > 0.24) problems.push(`se parece demasiado a un guion anterior (${maximumSimilarity.toFixed(2)})`);
  if (legacyPhrases.some((phrase) => normalized.includes(phrase))) problems.push('recicla una frase de la plantilla anterior');
  if (destination.id === 'religioso' && !/\b(?:genesis|exodo|levitico|numeros|deuteronomio|josue|jueces|rut|samuel|reyes|cronicas|esdras|nehemias|ester|job|salmo|salmos|proverbios|eclesiastes|isaias|jeremias|lamentaciones|ezequiel|daniel|oseas|joel|amos|abdias|jonas|miqueas|nahum|habacuc|sofonias|hageo|zacarias|malaquias|mateo|marcos|lucas|juan|hechos|romanos|corintios|galatas|efesios|filipenses|colosenses|tesalonicenses|timoteo|tito|filemon|hebreos|santiago|pedro|judas|apocalipsis)\s+\d+(?::\d+)?\b/i.test(referenceText)) {
    problems.push('no incluye una referencia biblica concreta');
  }
  return {
    passed: problems.length === 0,
    problems,
    word_count: words,
    topic_words: topicWords,
    mentioned_topic_words: mentionedTopicWords,
    maximum_recent_similarity: Number(maximumSimilarity.toFixed(4)),
  };
}

function responseOutputText(payload) {
  if (typeof payload?.output_text === 'string') return payload.output_text.trim();
  return (payload?.output || [])
    .flatMap((item) => item?.content || [])
    .map((item) => item?.text || '')
    .filter(Boolean)
    .join('\n')
    .trim();
}

// IA local (Ollama, sdcpp, speaches) con OpenAI como respaldo.
// AI_PROVIDER=local|openai; AI_FALLBACK_OPENAI=false desactiva el respaldo.
const aiProvider = String(process.env.AI_PROVIDER || 'local').trim().toLowerCase();
const aiFallbackToOpenai = !['0', 'false', 'off', 'no'].includes(
  String(process.env.AI_FALLBACK_OPENAI || 'true').trim().toLowerCase(),
);
const ollamaBaseUrl = (process.env.OLLAMA_BASE_URL || 'http://ollama:11434').replace(/\/+$/, '');
const ollamaScriptModel = process.env.OLLAMA_SCRIPT_MODEL || 'qwen3.5:9b';
const localImageBaseUrl = (process.env.LOCAL_IMAGE_BASE_URL || 'http://sdcpp:7860/v1').replace(/\/+$/, '');
const localSpeechBaseUrl = (process.env.LOCAL_SPEECH_BASE_URL || 'http://speaches:8000/v1').replace(/\/+$/, '');
const localSttModel = process.env.LOCAL_STT_MODEL || 'deepdml/faster-whisper-large-v3-turbo-ct2';
const localVideoImageSize = process.env.LOCAL_VIDEO_IMAGE_SIZE || '832x1472';
// Piper es_MX: Kokoro lee la "j" espanola como "k" ("abajo" -> "abaco").
const defaultLocalVoice = {
  model: process.env.LOCAL_TTS_MODEL || 'speaches-ai/piper-es_MX-claude-high',
  voice: process.env.LOCAL_TTS_VOICE || 'claude',
};
const studioSettingsPath = path.join(dataDir, 'studio-settings.json');
const studioSettingsDefaults = {
  // Guion con OpenAI (mejor redaccion); voz, imagenes y subtitulos con IA local.
  scriptProvider: String(process.env.AI_SCRIPT_PROVIDER || aiProvider).trim().toLowerCase(),
  voiceModel: defaultLocalVoice.model,
  voiceName: defaultLocalVoice.voice,
  voiceSpeed: {
    religioso: Number(process.env.VOICE_SPEED_RELIGIOSO || 0.9),
    fanspeliculas: Number(process.env.VOICE_SPEED_PELICULAS || 0.98),
  },
  // Pausa breve entre frases y ecualizacion/compresion suave para que la voz suene menos robotica.
  voiceNatural: true,
  sentencePause: 0.22,
  scenePause: 0.45,
  // Realismo (apagados por defecto): look de pelicula y clips reales de Pixabay como tomas de apoyo.
  cinematicLook: false,
  realClips: false,
  // Pagina de Facebook donde sale cada canal ("" = ninguna; sin valor = la de facebookDestinations).
  facebookPages: {},
  // Voz ElevenLabs (Crystal) solo en los primeros N videos reales de cada semana; el resto usa Piper.
  elevenLabs: {
    enabled: false,
    perWeek: 2,
    destinations: ['religioso'],
  },
  // Duracion por canal: "corto" (35-58 s, recomendado por los datos) o "clasico" (60-95 s).
  videoFormat: { religioso: 'corto', fanspeliculas: 'corto' },
  // Compilado automatico de los domingos: pausado (auditoria 2026-12-07: 23 vistas, 3 % visto).
  // El boton del Studio (Canales > Rendimiento) lo sigue armando a mano.
  weeklyCompilation: false,
  // La semana siguiente arranca sola cuando a la actual le queda un dia (los videos igual se aprueban a mano).
  autoWeek: true,
  // Fans Peliculas: foto real (Wikimedia Commons, licencia libre) cuando la escena nombra a un famoso.
  realPhotos: true,
};
let studioSettingsCache = null;

function studioSettings() {
  try {
    const mtime = fs.statSync(studioSettingsPath).mtimeMs;
    if (!studioSettingsCache || studioSettingsCache.mtime !== mtime) {
      const saved = JSON.parse(fs.readFileSync(studioSettingsPath, 'utf8'));
      studioSettingsCache = {
        mtime,
        value: {
          ...studioSettingsDefaults,
          ...saved,
          voiceSpeed: { ...studioSettingsDefaults.voiceSpeed, ...(saved.voiceSpeed || {}) },
          facebookPages: { ...studioSettingsDefaults.facebookPages, ...(saved.facebookPages || {}) },
          elevenLabs: { ...studioSettingsDefaults.elevenLabs, ...(saved.elevenLabs || {}) },
          videoFormat: { ...studioSettingsDefaults.videoFormat, ...(saved.videoFormat || {}) },
        },
      };
    }
    return studioSettingsCache.value;
  } catch {
    return studioSettingsDefaults;
  }
}

function localVoiceFor(destinationId) {
  const settings = studioSettings();
  return {
    model: settings.voiceModel,
    voice: settings.voiceName,
    speed: settings.voiceSpeed[destinationId] || 1,
  };
}
const videoFps = 30;
const pixabayApiKey = process.env.PIXABAY_API_KEY || '';
// Formato por canal. Datos de YouTube (2026-12-01): los Shorts de 30-50 s se ven completos y en bucle;
// los de 80-90 s se abandonan a la mitad. Se puede volver al formato clasico en Studio > Ajustes > Duracion.
const videoFormatPresets = {
  corto: {
    // Auditoria 2026-12-07: a 42-52 s la gente veia solo 9-27 s; a 29-38 s los videos se repetian en bucle.
    religioso: { minSeconds: 30, maxSeconds: 42, scenes: 5, sceneWords: [15, 19] },
    fanspeliculas: { minSeconds: 40, maxSeconds: 58, scenes: 7, sceneWords: [16, 20] },
  },
  clasico: {
    religioso: { minSeconds: 60, maxSeconds: 95, scenes: 9, sceneWords: [19, 23] },
    fanspeliculas: { minSeconds: 60, maxSeconds: 95, scenes: 9, sceneWords: [19, 23] },
  },
};

function videoFormatFor(destinationId) {
  const preset = studioSettings().videoFormat?.[destinationId] === 'clasico' ? 'clasico' : 'corto';
  const format = videoFormatPresets[preset][destinationId] || videoFormatPresets.clasico.religioso;
  return {
    ...format,
    preset,
    minWords: format.scenes * format.sceneWords[0],
    maxWords: format.scenes * format.sceneWords[1],
    // Escena (1-based) donde va la cita biblica.
    passageScene: format.scenes >= 9 ? 4 : 3,
  };
}

const realClipsDestinations = ['religioso'];
// Look de pelicula: leve camara en mano, menos nitidez, color de cine, vineta y grano.
const cinematicLookFilter = [
  "crop=1036:1842:x='22+9*sin(t*1.3)+4*sin(t*3.7)':y='39+8*sin(t*1.1+1)+4*sin(t*2.9)'",
  'scale=1080:1920:flags=bicubic',
  'gblur=sigma=0.45',
  'eq=contrast=1.05:saturation=0.9:gamma=0.98',
  "curves=all='0/0.04 0.5/0.5 1/0.96'",
  'colorbalance=rs=0.03:bs=-0.02:rh=0.02:bh=-0.03',
  'vignette=PI/5',
  'noise=alls=9:allf=t+u',
].join(',');

let activeVideoJob = null;
let lastVideoJob = null;

function logStep(message) {
  console.log(`[video ${new Date().toISOString()}] ${message}`);
  if (activeVideoJob) {
    activeVideoJob.logs.push({ at: Date.now(), message: String(message) });
    if (activeVideoJob.logs.length > 300) activeVideoJob.logs.shift();
  }
}

// La GPU solo puede generar un video a la vez; el segundo pedido recibe un error claro.
async function runVideoJob(source, label, task) {
  if (activeVideoJob) {
    const error = new Error(`Ya se esta generando un video (${activeVideoJob.label}, pedido desde ${activeVideoJob.source}). Intenta de nuevo cuando termine.`);
    error.code = 'VIDEO_JOB_BUSY';
    throw error;
  }
  const job = { id: crypto.randomBytes(4).toString('hex'), source, label, status: 'running', startedAt: Date.now(), logs: [] };
  activeVideoJob = job;
  try {
    const result = await task();
    job.status = 'done';
    job.contentId = result?.contentId || null;
    job.fileName = result?.fileName || null;
    job.test = Boolean(result?.test);
    return result;
  } catch (error) {
    job.status = 'error';
    job.error = error.message;
    throw error;
  } finally {
    job.finishedAt = Date.now();
    activeVideoJob = null;
    lastVideoJob = job;
  }
}

async function withAiProvider(task, { forceLocal = false, primary = aiProvider } = {}, runLocal, runOpenai) {
  if (primary === 'openai' && !forceLocal) {
    try {
      return { value: await runOpenai(), provider: 'openai' };
    } catch (error) {
      console.warn(`[ai] ${task}: fallo OpenAI (${error.message}); usando IA local de respaldo`);
      return { value: await runLocal(), provider: 'local' };
    }
  }
  try {
    return { value: await runLocal(), provider: 'local' };
  } catch (error) {
    if (forceLocal || !aiFallbackToOpenai || !openaiApiKey) throw error;
    console.warn(`[ai] ${task}: fallo local (${error.message}); usando OpenAI de respaldo`);
    return { value: await runOpenai(), provider: 'openai' };
  }
}

const videoPlanSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    hook: { type: 'string' },
    protagonist: { type: 'string' },
    scenes: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          narration: { type: 'string' },
          visual: { type: 'string' },
        },
        required: ['narration', 'visual'],
      },
    },
    pinned_comment: { type: 'string' },
  },
  required: ['hook', 'protagonist', 'scenes', 'pinned_comment'],
};

// Pasajes conocidos para que un modelo pequeno no invente citas.
const knownBiblePassages = [
  ['Salmo 34:18', 'el Señor está cerca de los quebrantados de corazón'],
  ['Salmo 46:10', 'debemos estar quietos y reconocer que él es Dios'],
  ['Salmo 55:22', 'podemos echar nuestra carga sobre el Señor y él nos sostendrá'],
  ['Salmo 121:1-2', 'nuestra ayuda viene del Señor, que hizo los cielos y la tierra'],
  ['Proverbios 3:5-6', 'debemos confiar en el Señor de todo corazón y no apoyarnos en nuestra propia prudencia'],
  ['Isaías 40:31', 'los que esperan en el Señor renuevan sus fuerzas'],
  ['Isaías 41:10', 'no debemos temer, porque Dios está con nosotros'],
  ['Lamentaciones 3:22-23', 'las misericordias de Dios se renuevan cada mañana'],
  ['Josué 1:9', 'debemos ser fuertes y valientes, porque Dios está con nosotros dondequiera que vayamos'],
  ['Mateo 6:34', 'no debemos afanarnos por el día de mañana'],
  ['Mateo 11:28', 'Jesús invita a los cansados a venir a él para encontrar descanso'],
  ['Juan 14:27', 'Jesús nos deja su paz'],
  ['Romanos 8:28', 'a los que aman a Dios todas las cosas les ayudan a bien'],
  ['Romanos 12:12', 'debemos estar gozosos en la esperanza, ser pacientes en la tribulación y constantes en la oración'],
  ['2 Corintios 12:9', 'la gracia de Dios nos basta y su poder se perfecciona en la debilidad'],
  ['Filipenses 4:6-7', 'no debemos inquietarnos por nada, sino presentar nuestras peticiones a Dios, y su paz guardará nuestro corazón'],
  ['Santiago 1:5', 'si nos falta sabiduría, podemos pedírsela a Dios'],
  ['1 Pedro 5:7', 'podemos echar toda nuestra ansiedad sobre Dios, porque él cuida de nosotros'],
  ['Marcos 1:35', 'Jesús se levantó muy de mañana y se fue a un lugar apartado a orar'],
];

// Elige un pasaje que no aparezca en los guiones recientes.
function pickBiblePassage(idea, generationVersion, recentScripts) {
  const recent = normalizeContentKey(recentScripts.join(' '));
  const unused = knownBiblePassages.filter(([ref]) => !recent.includes(normalizeContentKey(ref.split(':')[0])));
  const pool = unused.length ? unused : knownBiblePassages;
  const seed = parseInt(crypto.createHash('sha1').update(`${idea}:${generationVersion}:${Date.now()}`).digest('hex').slice(0, 8), 16);
  return pool[seed % pool.length];
}

async function chooseBiblePassage(idea, generationVersion, recentScripts, { forceLocal }) {
  const recent = normalizeContentKey(recentScripts.join(' '));
  const unused = knownBiblePassages.filter(([ref]) => !recent.includes(normalizeContentKey(ref.split(':')[0])));
  const pool = unused.length >= 4 ? unused : knownBiblePassages;
  if (aiProvider === 'openai' && !forceLocal) return pickBiblePassage(idea, generationVersion, recentScripts);
  try {
    const response = await fetch(`${ollamaBaseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: ollamaScriptModel,
        messages: [{
          role: 'user',
          content: `Tema de un video devocional: "${idea}".\nElige el pasaje cuya idea encaja MEJOR con el tema:\n${pool.map(([ref, gist], index) => `${index + 1}. ${ref}: ${gist}`).join('\n')}\nResponde en JSON con el numero.`,
        }],
        format: { type: 'object', properties: { choice: { type: 'integer', enum: pool.map((_, index) => index + 1) } }, required: ['choice'] },
        think: false,
        stream: false,
        options: { temperature: 0.2, num_predict: 30 },
      }),
      signal: AbortSignal.timeout(3 * 60 * 1000),
    });
    const payload = await response.json();
    const choice = pool[Number(JSON.parse(payload.message?.content || '{}').choice) - 1];
    if (choice) return choice;
  } catch (error) {
    logStep(`no se pudo elegir pasaje con el modelo (${error.message}); se elige al azar`);
  }
  return pickBiblePassage(idea, generationVersion, recentScripts);
}

function hasBibleReference(text, ref) {
  return normalizeContentKey(text).includes(normalizeContentKey(ref.split(':')[0]));
}

// Si el modelo olvida la cita, se inserta con su sentido correcto en la escena 4.
function ensureBibleReference(plan, passage, passageScene = 4) {
  const [ref, gist] = passage;
  if (plan.scenes.some((scene) => hasBibleReference(scene.narration, ref))) return false;
  const target = plan.scenes[Math.min(passageScene - 1, plan.scenes.length - 1)];
  if (target) target.narration = `${ref} nos recuerda que ${gist}. ${target.narration}`;
  return true;
}

function buildVideoPlanPrompt({ destination, idea, generationVersion, recentScripts, feedback, passage, facts = null }) {
  const format = videoFormatFor(destination.id);
  const n = format.scenes;
  const [wordsMin, wordsMax] = format.sceneWords;
  const angles = destination.id === 'religioso'
    ? ['una escena cotidiana concreta', 'una pregunta honesta y una respuesta biblica', 'un contraste antes y despues', 'tres pasos practicos unidos por una sola idea']
    : ['lo que paso y por que importa', 'una pregunta que el publico se esta haciendo', 'el antes y el despues de la historia', 'tres datos que pocos conocen'];
  const angle = angles[(generationVersion - 1) % angles.length];
  let channelRules;
  if (destination.id === 'religioso' && n >= 9) {
    channelRules = [
      'Estructura: escena 1 gancho con una situacion cotidiana concreta en segunda persona; escenas 2-3 lo que se siente y por que duele; escena 4 el giro con el pasaje biblico;',
      'escenas 5-7 que significa el pasaje y como se aplica; escena 8 una accion practica concreta para hoy; escena 9 cierre esperanzador y una invitacion a comentar o compartir.',
    ].join(' ');
  } else if (destination.id === 'religioso') {
    channelRules = [
      'Estructura: escena 1 gancho que nombra un dolor o situacion concreta en segunda persona (ej. "Si llevas semanas orando y sientes que Dios no responde"); escena 2 lo que se siente y por que duele;',
      `escena ${format.passageScene} el giro con el pasaje biblico; las siguientes, que significa y una accion practica concreta; la ultima, cierre esperanzador con una pregunta corta para que comenten.`,
    ].join(' ');
  } else {
    channelRules = [
      'El canal comenta farandula y telenovelas/series (dominicanas, mexicanas y turcas) para fans latinos, con opinion propia y tono cercano, nunca cruel.',
      `Estructura: escena 1 gancho con el dato mas llamativo; escenas 2 a ${n - 2} cuentan que paso o de que trata, con contexto y por que importa a los fans; escena ${n - 1} tu opinion o lo que podria venir; escena ${n} una pregunta concreta para que comenten.`,
      facts?.length
        ? 'Usa SOLO los hechos de las noticias de abajo. Atribuyelos ("segun medios", "se reporta", "en entrevista dijo"). Si algo no esta en las noticias, no lo afirmes.'
        : 'No hay noticias de apoyo: habla solo de la obra (trama, personajes, por que engancho) con lo ampliamente conocido. No hagas afirmaciones sobre la vida privada de personas reales.',
      'Nunca inventes declaraciones, fechas, cifras, romances, peleas, delitos ni enfermedades. Nada de insultos ni burlas sobre el fisico de nadie. Sin spoilers del final sin avisar.',
    ].join(' ');
  }
  if (destination.id === 'religioso') {
    channelRules += ` OBLIGATORIO: la narracion de la escena ${format.passageScene} empieza con "${passage[0]} nos recuerda que" y explica su idea: ${passage[1]}. No cites otros pasajes. Respeta esa idea; no le agregues promesas que no dice.`;
  }
  const visualRules = destination.id === 'religioso'
    ? 'Ambientes reales latinoamericanos, luz natural calida y esperanzadora; personas reales con expresiones naturales (sin rostros de famosos); nada oscuro, tetrico ni de terror.'
    : 'NUNCA muestres ni nombres a personas reales ni actores: el campo "visual" no puede contener nombres propios. Usa escenas evocadoras: un set de television con luces, un estudio de radio con microfonos, una sala viendo telenovela, un celular con redes sociales (sin texto legible), una hacienda mexicana, una calle de Estambul, una mansion elegante, una pareja anonima en escena dramatica; colores vivos.';
  const previous = recentScripts.slice(0, 5).map((value, index) => (
    `${index + 1}. ${String(value).replace(/\s+/g, ' ').slice(0, 320)}`
  )).join('\n');
  const factsText = facts?.length
    ? `Noticias de apoyo (unica fuente de hechos):\n${facts.map((fact, index) => `${index + 1}. ${fact.title} — ${fact.snippet} (${fact.source}${fact.date ? `, ${fact.date}` : ''})`).join('\n')}`
    : '';
  return [
    `Crea el plan de un video vertical corto (Reels/Shorts/TikTok) en espanol latino para ${destination.destination}.`,
    `Tema exacto: ${idea}`,
    `Version de generacion: ${generationVersion}. Enfoque narrativo: ${angle}.`,
    factsText,
    'Devuelve JSON con "hook", "protagonist", "scenes" y "pinned_comment".',
    '- "hook": frase gancho de 3 a 7 palabras que se mostrara en pantalla al inicio.',
    '- "protagonist": EN INGLES, aspecto fijo de la persona principal (anonima, inventada): genero, edad, rasgos, cabello y ropa con colores (ej. "a Latina woman in her 30s with long straight dark brown hair, wearing a mustard yellow sweater and blue jeans").',
    `- "scenes": EXACTAMENTE ${n} escenas en orden. Cada escena tiene:`,
    `  * "narration": 1 o 2 oraciones habladas que sumen entre ${wordsMin} y ${wordsMax} palabras (cuentalas), en espanol latino, con tildes y signos correctos.`,
    '  * "visual": descripcion EN INGLES de una sola fotografia realista que muestre literalmente lo que dice esa narracion: sujeto, accion, lugar, luz y tipo de plano (close-up, medium shot o wide shot). Si la narracion es abstracta, muestra a una persona viviendo esa situacion.',
    '  Si la misma persona aparece en varias escenas, define su aspecto una vez (edad, cabello, ropa con colores) y COPIA esa misma descripcion completa en cada "visual" donde aparezca.',
    `- "pinned_comment": un comentario del canal para fijar debajo del video: una pregunta corta y concreta sobre el tema (maximo 20 palabras) que invite a responder con una experiencia u opinion. Sin emojis ni hashtags.`,
    `Asi el guion completo queda entre ${format.minWords} y ${format.maxWords} palabras (unos ${format.minSeconds} a ${format.maxSeconds - 5} segundos de locucion). Ninguna escena puede pasar de ${wordsMax + 2} palabras.`,
    'La primera escena es el gancho: una frase especifica que atrape en los primeros 2 segundos, sin saludos ni introducciones. La ultima escena cierra la idea con una llamada a la accion propia.',
    destination.id === 'religioso'
      ? 'GANCHO (lo mas importante: la gente decide en 2 segundos si se queda): la PRIMERA oracion tiene como maximo 12 palabras y nombra un dolor concreto en segunda persona o hace una pregunta directa ("¿Sientes que oras y nadie te escucha?", "Si hoy no tienes fuerzas para orar"). El "hook" en pantalla dice lo mismo con otras palabras. Nada de frases generales sobre Dios en la escena 1. La ultima frase debe enlazar con la primera, para que al repetirse el video se sienta continuo.'
      : '',
    `Usa en el guion estas palabras clave del tema: ${significantTopicWords(idea).join(', ')}.`,
    'La narracion es SOLO lo que se escucha en voz alta: nunca menciones la pantalla, la camara, la imagen ni lo que el espectador ve; esas descripciones van solo en "visual".',
    destination.id === 'religioso'
      ? 'Habla directo al espectador (tu). No inventes personajes con nombre propio. Todo el guion desarrolla UNA sola idea central y cada escena continua logicamente la anterior.'
      : 'Habla directo al espectador (tu). Solo nombra personas, novelas o series que aparecen en el tema o en las noticias. Todo el guion desarrolla UNA sola historia y cada escena continua la anterior.',
    'Cada frase debe aportar informacion o progresion; evita relleno, frases comodin, metaforas forzadas, repeticiones y una introduccion que solo repita el titulo.',
    'No uses emojis, hashtags, comillas ni Markdown.',
    channelRules,
    `Reglas visuales: ${visualRules} Varia lugares y tipos de plano entre escenas. Nunca pidas texto, letreros, logos ni marcas de agua dentro de la imagen.`,
    previous ? `No reutilices redaccion ni estructura de estos guiones recientes:\n${previous}` : '',
    feedback.length ? `Corrige ademas estos problemas detectados por el validador:\n- ${feedback.join('\n- ')}` : '',
  ].filter(Boolean).join('\n');
}

async function requestVideoPlanLocal(prompt) {
  const response = await fetch(`${ollamaBaseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: ollamaScriptModel,
      messages: [
        { role: 'system', content: 'Eres un guionista profesional de videos cortos para redes sociales en espanol latino. Respondes solo con JSON valido.' },
        { role: 'user', content: prompt },
      ],
      format: videoPlanSchema,
      think: false,
      stream: false,
      options: { temperature: 0.7, num_predict: 3072, num_ctx: 8192 },
    }),
    signal: AbortSignal.timeout(10 * 60 * 1000),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`Ollama respondio HTTP ${response.status}: ${payload.error || ''}`);
  return JSON.parse(payload.message?.content || '{}');
}

async function requestVideoPlanOpenai(prompt) {
  if (!openaiApiKey) throw new Error('OPENAI_API_KEY is not configured');
  const response = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${openaiApiKey}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: openaiScriptModel,
      input: prompt,
      reasoning: { effort: 'low' },
      max_output_tokens: 3000,
      text: { format: { type: 'json_schema', name: 'video_plan', schema: videoPlanSchema, strict: true } },
      store: false,
    }),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(`No se pudo generar el guion (${payload.error?.code || `HTTP_${response.status}`}).`);
    error.code = 'SCRIPT_PROVIDER_FAILED';
    throw error;
  }
  return JSON.parse(responseOutputText(payload) || '{}');
}

function cleanVideoPlan(raw) {
  const scenes = (Array.isArray(raw?.scenes) ? raw.scenes : [])
    .map((scene) => ({
      narration: polishSpanishText(String(scene?.narration || '').replace(/\s+/g, ' ').replace(/["“”*#]/g, '').trim()),
      visual: String(scene?.visual || '').replace(/\s+/g, ' ').trim(),
    }))
    .filter((scene) => scene.narration);
  return {
    hook: polishSpanishText(String(raw?.hook || '').replace(/["“”*#]/g, '').trim()),
    protagonist: String(raw?.protagonist || '').replace(/\s+/g, ' ').trim(),
    pinnedComment: polishSpanishText(String(raw?.pinned_comment || '').replace(/["“”*#]/g, '').replace(/\s+/g, ' ').trim()).slice(0, 200),
    scenes,
  };
}

function videoPlanProblems(plan, destination) {
  const problems = [];
  const format = videoFormatFor(destination?.id);
  if (plan.scenes.length < format.scenes - 1 || plan.scenes.length > format.scenes + 1) problems.push(`tiene ${plan.scenes.length} escenas; deben ser ${format.scenes}`);
  if (!plan.hook || wordCount(plan.hook) > 9) problems.push('el hook debe tener entre 3 y 7 palabras');
  plan.scenes.forEach((scene, index) => {
    // En peliculas "camara", "pantalla" o "imagen" son vocabulario normal; en devocionales delatan instrucciones visuales.
    const directions = destination?.id === 'religioso'
      ? /\b(pantalla|camara|cámara|imagen|exactamente asi|exactamente así|mientras (ves|miras|observas))\b/i
      : /\b(exactamente asi|exactamente así|mientras (ves|miras|observas))\b/i;
    if (directions.test(scene.narration)) {
      problems.push(`la narracion de la escena ${index + 1} describe la imagen o la camara; eso va solo en "visual"`);
    }
    if (wordCount(scene.narration) > format.sceneWords[1] + 14) problems.push(`la narracion de la escena ${index + 1} es demasiado larga`);
    if (scene.visual.length < 25) problems.push(`la escena ${index + 1} no tiene una descripcion visual concreta`);
    // Los nombres (actores, titulos de novelas) no deben llegar al generador de imagenes: se quitan del visual
    // en vez de rechazar el guion (rechazarlo hacia fallar casi todas las novelas).
    if (destination?.id === 'fanspeliculas') {
      for (const name of properNamesIn(plan.ideaText || '')) {
        scene.visual = scene.visual.replace(new RegExp(`\\b${name}\\b`, 'giu'), '').replace(/\s{2,}/g, ' ').trim();
      }
      if (scene.visual.length < 25) scene.visual = `${scene.visual} escena dramatica de telenovela, personajes anonimos`.trim();
    }
  });
  return problems;
}

// Kokoro lee mejor "Mateo 11, versiculo 28" que "Mateo 11:28".
function speechText(text) {
  return String(text)
    .replace(/(\d+):(\d+)\s*[-–]\s*(\d+)/g, '$1, versículos $2 al $3')
    .replace(/(\d+):(\d+)/g, '$1, versículo $2');
}

async function generateLocalSpeech(text, destinationId, format, speedOverride = null) {
  const { model, voice, speed: baseSpeed } = localVoiceFor(destinationId);
  const speed = speedOverride || baseSpeed;
  const response = await fetch(`${localSpeechBaseUrl}/audio/speech`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, voice, speed, input: speechText(text), response_format: format }),
    signal: AbortSignal.timeout(5 * 60 * 1000),
  });
  if (!response.ok) throw new Error(`speaches TTS HTTP ${response.status}`);
  const audio = Buffer.from(await response.arrayBuffer());
  if (audio.length < 1000) throw new Error('speaches devolvio un audio vacio');
  return audio;
}

async function generateSpeech(text, destinationId = null, { format = 'mp3', forceLocal = false, speed = null } = {}) {
  assertAllowedText(text);
  return withAiProvider(
    'voz',
    { forceLocal },
    () => generateLocalSpeech(text, destinationId, format, speed),
    () => generateOpenAiSpeech(text, destinationId),
  );
}

// ---------------------------------------------------------------------------
// ElevenLabs: voz premium limitada (por defecto 2 videos por semana). Si algo falla
// (sin clave, sin cuota, error HTTP, duracion fuera de rango) el video sigue con Piper.
const elevenLabsApiKey = process.env.ELEVENLABS_API_KEY || '';
const elevenLabsVoiceId = process.env.ELEVENLABS_VOICE_ID || '';
const elevenLabsModel = process.env.ELEVENLABS_MODEL || 'eleven_multilingual_v2';
const elevenLabsUsagePath = path.join(dataDir, 'elevenlabs-usage.json');

// Semana de lunes a domingo en hora local: la clave es la fecha del lunes.
function localWeekKey(time = Date.now()) {
  const day = new Date(`${localDateKey(time)}T12:00:00Z`);
  day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
  return day.toISOString().slice(0, 10);
}

function elevenLabsUsage() {
  try {
    const saved = JSON.parse(fs.readFileSync(elevenLabsUsagePath, 'utf8'));
    return Array.isArray(saved.videos) ? saved : { videos: [] };
  } catch {
    return { videos: [] };
  }
}

function elevenLabsWeekStatus(time = Date.now()) {
  const settings = studioSettings().elevenLabs;
  const week = localWeekKey(time);
  const used = elevenLabsUsage().videos.filter((video) => video.week === week && !video.failed).length;
  return {
    configured: Boolean(elevenLabsApiKey && elevenLabsVoiceId),
    enabled: Boolean(settings.enabled),
    week,
    used,
    perWeek: settings.perWeek,
    remaining: Math.max(0, settings.perWeek - used),
    destinations: settings.destinations,
  };
}

function recordElevenLabsVideo(entry) {
  const usage = elevenLabsUsage();
  usage.videos.push({ week: localWeekKey(), at: new Date().toISOString(), ...entry });
  usage.videos = usage.videos.slice(-200);
  writeJson(elevenLabsUsagePath, usage);
  fs.chmodSync(elevenLabsUsagePath, 0o600);
}

async function elevenLabsCharactersLeft() {
  const response = await fetch('https://api.elevenlabs.io/v1/user/subscription', {
    headers: { 'xi-api-key': elevenLabsApiKey },
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`ElevenLabs suscripcion HTTP ${response.status}`);
  const payload = await response.json();
  return Number(payload.character_limit || 0) - Number(payload.character_count || 0);
}

// Decide (antes de gastar nada) si este video lleva voz ElevenLabs. Devuelve un motivo si no.
async function elevenLabsDecision(destinationId, script, { test = false, force = false } = {}) {
  const status = elevenLabsWeekStatus();
  if (!status.configured) return { use: false, reason: 'sin ELEVENLABS_API_KEY/VOICE_ID' };
  if (!force) {
    if (test) return { use: false, reason: 'las pruebas no gastan cuota' };
    if (!status.enabled) return { use: false, reason: 'desactivado en Ajustes' };
    if (!status.destinations.includes(destinationId)) return { use: false, reason: `canal ${destinationId} no incluido` };
    if (status.remaining <= 0) return { use: false, reason: `cupo semanal usado (${status.used}/${status.perWeek})` };
  }
  try {
    const left = await elevenLabsCharactersLeft();
    const needed = Math.ceil(speechText(script).length * 1.05);
    if (left < needed) return { use: false, reason: `cuota insuficiente (${left} caracteres, hacen falta ${needed})` };
    return { use: true, left, needed };
  } catch (error) {
    return { use: false, reason: error.message };
  }
}

async function generateElevenLabsSpeech(text, { speed = 1, model = elevenLabsModel } = {}) {
  const response = await fetch(
    `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(elevenLabsVoiceId)}?output_format=mp3_44100_128`,
    {
      method: 'POST',
      headers: { 'xi-api-key': elevenLabsApiKey, 'content-type': 'application/json', accept: 'audio/mpeg' },
      body: JSON.stringify({
        text: speechText(text),
        model_id: model,
        language_code: model.includes('v2_5') ? 'es' : undefined,
        voice_settings: { stability: 0.5, similarity_boost: 0.75, style: 0, use_speaker_boost: true, speed: Math.min(1.2, Math.max(0.7, speed)) },
      }),
      signal: AbortSignal.timeout(3 * 60 * 1000),
    },
  );
  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).slice(0, 200);
    throw new Error(`ElevenLabs TTS HTTP ${response.status} ${detail}`);
  }
  const audio = Buffer.from(await response.arrayBuffer());
  if (audio.length < 1000) throw new Error('ElevenLabs devolvio un audio vacio');
  return audio;
}

// Una llamada por escena (mejor entonacion que por frase); mismos tiempos y pausas que Piper.
async function synthesizeScenesElevenLabs(plan, workDir, { speed = 1 } = {}) {
  const scenes = [];
  let elapsed = 0;
  for (const [index, scene] of plan.scenes.entries()) {
    const srcPath = path.join(workDir, `voice-el-${index + 1}.mp3`);
    const wavPath = path.join(workDir, `voice-el-${index + 1}.wav`);
    fs.writeFileSync(srcPath, await generateElevenLabsSpeech(scene.narration, { speed }), { mode: 0o600 });
    const trimmedPath = `${wavPath}.trim.wav`;
    await runCommand('ffmpeg', ['-y', '-v', 'error', '-i', srcPath, '-af', 'aresample=48000', '-ac', '1', '-ar', '48000', '-c:a', 'pcm_s16le', trimmedPath]);
    const speech = await probeMediaDuration(trimmedPath);
    await runCommand('ffmpeg', ['-y', '-v', 'error', '-i', trimmedPath, '-af', `apad=pad_dur=${studioSettings().scenePause}`, '-ac', '1', '-ar', '48000', '-c:a', 'pcm_s16le', wavPath]);
    for (const file of [srcPath, trimmedPath]) fs.rmSync(file, { force: true });
    const total = await probeMediaDuration(wavPath);
    scenes.push({ ...scene, wavPath, start: elapsed, speechEnd: elapsed + speech, end: elapsed + total });
    elapsed += total;
  }
  return { scenes, providers: new Set(['elevenlabs']), audioDuration: elapsed, speechDuration: scenes[scenes.length - 1].speechEnd };
}

// Rehace la locucion ya aprobada con ElevenLabs. Si no cabe en 60-95 s o falla, devuelve null (queda Piper).
async function upgradeVoiceWithElevenLabs(plan, destination, workDir, script, { test = false, force = false } = {}) {
  const decision = await elevenLabsDecision(destination.id, script, { test, force });
  if (!decision.use) {
    logStep(`voz ElevenLabs: no (${decision.reason})`);
    return null;
  }
  logStep(`voz ElevenLabs: si (${decision.needed} de ${decision.left} caracteres)`);
  const { minSeconds: minimumNarrationSeconds, maxSeconds: maximumNarrationSeconds } = videoFormatFor(destination.id);
  let charsUsed = 0;
  try {
    let voice = await synthesizeScenesElevenLabs(plan, workDir);
    charsUsed += decision.needed;
    const tooShort = voice.speechDuration < minimumNarrationSeconds + 0.5;
    const tooLong = voice.speechDuration > maximumNarrationSeconds;
    if (tooShort || tooLong) {
      const target = tooShort ? minimumNarrationSeconds + 3 : maximumNarrationSeconds - 5;
      const speed = Math.min(1.15, Math.max(0.85, voice.speechDuration / target));
      const left = await elevenLabsCharactersLeft().catch(() => 0);
      if (left < decision.needed) throw new Error(`duracion ${voice.speechDuration.toFixed(1)}s y sin cuota para corregirla`);
      logStep(`voz ElevenLabs de ${voice.speechDuration.toFixed(1)}s; ajustando velocidad a ${speed.toFixed(2)}`);
      voice = await synthesizeScenesElevenLabs(plan, workDir, { speed });
      charsUsed += decision.needed;
      if (voice.speechDuration < minimumNarrationSeconds || voice.speechDuration > maximumNarrationSeconds) {
        throw new Error(`duracion ${voice.speechDuration.toFixed(1)}s fuera de rango`);
      }
    }
    if (!force) recordElevenLabsVideo({ destinationId: destination.id, workDir: path.basename(workDir), chars: charsUsed, seconds: Number(voice.speechDuration.toFixed(1)) });
    return voice;
  } catch (error) {
    logStep(`voz ElevenLabs fallo (${error.message}); se queda la voz Piper`);
    for (const file of fs.readdirSync(workDir).filter((name) => name.startsWith('voice-el-'))) fs.rmSync(path.join(workDir, file), { force: true });
    if (charsUsed && !force) recordElevenLabsVideo({ destinationId: destination.id, workDir: path.basename(workDir), chars: charsUsed, failed: true });
    return null;
  }
}

async function transcribeWordsLocal(audio, prompt = '') {
  const form = new FormData();
  if (prompt) form.append('prompt', prompt.slice(0, 600));
  form.append('file', new Blob([audio], { type: 'audio/wav' }), 'voice.wav');
  form.append('model', localSttModel);
  form.append('language', 'es');
  form.append('response_format', 'verbose_json');
  form.append('timestamp_granularities[]', 'word');
  const response = await fetch(`${localSpeechBaseUrl}/audio/transcriptions`, {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(10 * 60 * 1000),
  });
  if (!response.ok) throw new Error(`speaches STT HTTP ${response.status}`);
  return (await response.json()).words || [];
}

async function transcribeWordsOpenai(audio) {
  if (!openaiApiKey) throw new Error('OPENAI_API_KEY is not configured');
  const form = new FormData();
  form.append('file', new Blob([audio], { type: 'audio/wav' }), 'voice.wav');
  form.append('model', 'whisper-1');
  form.append('language', 'es');
  form.append('response_format', 'verbose_json');
  form.append('timestamp_granularities[]', 'word');
  const response = await fetch('https://api.openai.com/v1/audio/transcriptions', {
    method: 'POST',
    headers: { authorization: `Bearer ${openaiApiKey}` },
    body: form,
  });
  if (!response.ok) throw new Error(`OpenAI STT HTTP ${response.status}`);
  return (await response.json()).words || [];
}

async function generateLocalImage(prompt, size) {
  // Si otro servicio cargo el LLM en la GPU a mitad de la imagen, sdcpp falla por VRAM;
  // el gateway descarga el LLM al inicio de cada pedido, asi que reintentar suele bastar.
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await requestLocalImage(prompt, size);
    } catch (error) {
      if (attempt >= 3) throw error;
      logStep(`imagen fallo (intento ${attempt}): ${error.message.split('\n').pop().slice(0, 160)}; reintentando`);
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  }
}

async function requestLocalImage(prompt, size) {
  const response = await fetch(`${localImageBaseUrl}/images/generations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'z-image-turbo', prompt, size, n: 1 }),
    signal: AbortSignal.timeout(20 * 60 * 1000),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`sdcpp HTTP ${response.status}: ${payload.error?.message || ''}`.slice(0, 300));
  const b64 = payload.data?.[0]?.b64_json;
  if (!b64) throw new Error('sdcpp no devolvio b64_json');
  return Buffer.from(b64, 'base64');
}

async function generateImage(prompt, { size = '1024x1536', forceLocal = false } = {}) {
  assertAllowedText(prompt);
  const result = await withAiProvider(
    'imagen',
    { forceLocal },
    () => generateLocalImage(prompt, size),
    () => generateOpenAiImage(prompt),
  );
  setServiceStatus('media_provider', 'ready', { provider: result.provider });
  return result;
}

// Una locucion por escena: asi cada imagen dura exactamente lo que se habla de ella.
function splitSentences(text) {
  const parts = String(text).split(/(?<=[.!?…;])\s+/).map((part) => part.trim()).filter(Boolean);
  return parts.length ? parts : [String(text)];
}

// Ecualizacion calida, compresion suave y un poco de sala: Piper suena menos "de laboratorio".
const naturalVoiceFilter = [
  'highpass=f=75',
  'equalizer=f=180:t=q:w=1:g=2.5',
  'equalizer=f=3200:t=q:w=1.2:g=1.5',
  'equalizer=f=7500:t=q:w=2:g=-2',
  'acompressor=threshold=-20dB:ratio=2.5:attack=8:release=160:makeup=2',
  'aecho=0.85:0.5:28|47:0.10|0.06',
].join(',');

// Una locucion por frase con pausas cortas entre frases y una pausa mayor entre escenas.
async function synthesizeSpeechFile(text, destinationId, outPath, { forceLocal = false, speed = null, tailPause = 0.45 } = {}) {
  const settings = studioSettings();
  const sentences = splitSentences(text);
  const parts = [];
  const providers = new Set();
  for (const [index, sentence] of sentences.entries()) {
    const { value: audio, provider } = await generateSpeech(sentence, destinationId, { format: 'wav', forceLocal, speed });
    providers.add(provider);
    const rawPath = `${outPath}.${index + 1}.src`;
    const partPath = `${outPath}.${index + 1}.wav`;
    fs.writeFileSync(rawPath, audio, { mode: 0o600 });
    const pause = index === sentences.length - 1 ? 0 : settings.sentencePause;
    await runCommand('ffmpeg', ['-y', '-v', 'error', '-i', rawPath, '-af', `aresample=48000,apad=pad_dur=${pause}`, '-ac', '1', '-ar', '48000', '-c:a', 'pcm_s16le', partPath]);
    fs.rmSync(rawPath, { force: true });
    parts.push(partPath);
  }
  const listPath = `${outPath}.list`;
  fs.writeFileSync(listPath, parts.map((file) => `file '${file.replace(/'/g, "'\\''")}'`).join('\n'), { mode: 0o600 });
  const joinedPath = `${outPath}.joined.wav`;
  await runCommand('ffmpeg', ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', listPath, '-c', 'copy', joinedPath]);
  const speech = await probeMediaDuration(joinedPath);
  const filters = [settings.voiceNatural && providers.has('local') ? naturalVoiceFilter : null, `apad=pad_dur=${tailPause}`].filter(Boolean).join(',');
  await runCommand('ffmpeg', ['-y', '-v', 'error', '-i', joinedPath, '-af', filters, '-ac', '1', '-ar', '48000', '-c:a', 'pcm_s16le', outPath]);
  for (const file of [...parts, listPath, joinedPath]) fs.rmSync(file, { force: true });
  return { speech, total: await probeMediaDuration(outPath), providers };
}

async function synthesizeScenes(plan, destination, workDir, { forceLocal, speed = null }) {
  const scenes = [];
  const providers = new Set();
  let elapsed = 0;
  for (const [index, scene] of plan.scenes.entries()) {
    const wavPath = path.join(workDir, `voice-${index + 1}.wav`);
    const result = await synthesizeSpeechFile(scene.narration, destination.id, wavPath, {
      forceLocal,
      speed,
      tailPause: studioSettings().scenePause,
    });
    result.providers.forEach((provider) => providers.add(provider));
    scenes.push({ ...scene, wavPath, start: elapsed, speechEnd: elapsed + result.speech, end: elapsed + result.total });
    elapsed += result.total;
  }
  return { scenes, providers, audioDuration: elapsed, speechDuration: scenes[scenes.length - 1].speechEnd };
}

async function generateQualifiedVideoPlan({ destination, idea, generationVersion, workDir, forceLocal = false, test = false, forceElevenLabs = false }) {
  const recentScripts = recentVideoScripts(destination.id);
  const { minSeconds: minimumNarrationSeconds, maxSeconds: maximumNarrationSeconds } = videoFormatFor(destination.id);
  const passage = destination.id === 'religioso' ? await chooseBiblePassage(idea, generationVersion, recentScripts, { forceLocal }) : null;
  if (passage) logStep(`pasaje elegido: ${passage[0]}`);
  // Farandula y novelas: el guion se apoya solo en noticias reales (SearXNG), nunca en lo que "recuerde" el modelo.
  const facts = destination.id === 'fanspeliculas' ? await factsForIdea(idea).catch((error) => {
    logStep(`sin noticias de apoyo (${error.message})`);
    return [];
  }) : null;
  if (facts) logStep(`noticias de apoyo: ${facts.length}`);
  let feedback = [];
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const prompt = buildVideoPlanPrompt({ destination, idea, generationVersion, recentScripts, feedback, passage, facts });
    assertAllowedText(prompt);
    logStep(`guion intento ${attempt} (${destination.id})`);
    const { value: rawPlan, provider: scriptProvider } = await withAiProvider(
      'guion',
      { forceLocal, primary: studioSettings().scriptProvider },
      () => requestVideoPlanLocal(prompt),
      () => requestVideoPlanOpenai(prompt),
    );
    const plan = cleanVideoPlan(rawPlan);
    plan.ideaText = idea;
    const referenceInserted = passage ? ensureBibleReference(plan, passage, videoFormatFor(destination.id).passageScene) : false;
    if (referenceInserted) logStep(`cita ${passage[0]} insertada por el codigo`);
    writeJson(path.join(workDir, `plan-attempt-${attempt}.json`), plan);
    const script = plan.scenes.map((scene) => scene.narration).join(' ');
    assertAllowedText(script, plan.hook, idea, destination.caption);
    const quality = scriptQualityReport(script, destination, idea, recentScripts);
    const problems = [...videoPlanProblems(plan, destination), ...quality.problems];
    if (problems.length) {
      logStep(`guion rechazado (${wordCount(script)} palabras, ${plan.scenes.length} escenas): ${problems.join('; ')}`);
      feedback = problems;
      continue;
    }

    logStep(`locucion de ${plan.scenes.length} escenas`);
    let voice = await synthesizeScenes(plan, destination, workDir, { forceLocal });
    // Fuera de rango: primero se ajusta la velocidad de la voz (hasta ±15%) en vez de reescribir el guion.
    const outOfRange = voice.speechDuration < minimumNarrationSeconds + 0.5 || voice.speechDuration > maximumNarrationSeconds;
    if (outOfRange && voice.providers.has('local')) {
      const target = voice.speechDuration < minimumNarrationSeconds + 0.5 ? minimumNarrationSeconds + 3 : maximumNarrationSeconds - 5;
      const baseSpeed = localVoiceFor(destination.id).speed;
      const speed = Math.min(1.25, Math.max(0.82, baseSpeed * (voice.speechDuration / target)));
      logStep(`locucion de ${voice.speechDuration.toFixed(1)}s; ajustando velocidad a ${speed.toFixed(2)}`);
      voice = await synthesizeScenes(plan, destination, workDir, { forceLocal, speed });
    }
    if (voice.speechDuration >= minimumNarrationSeconds && voice.speechDuration <= maximumNarrationSeconds) {
      // Guion y duracion ya aprobados con Piper (gratis): recien ahora se gasta cuota de ElevenLabs.
      const premium = await upgradeVoiceWithElevenLabs(plan, destination, workDir, script, { test, force: forceElevenLabs });
      if (premium) {
        for (const scene of voice.scenes) fs.rmSync(scene.wavPath, { force: true });
        voice = premium;
      }
    }
    const { scenes, providers, audioDuration, speechDuration } = voice;
    if (speechDuration < minimumNarrationSeconds) {
      logStep(`locucion corta: ${speechDuration.toFixed(1)}s`);
      feedback = [`la locucion duro ${speechDuration.toFixed(1)} segundos y necesita mas de ${minimumNarrationSeconds}; amplia el desarrollo sin repetir ideas`];
      continue;
    }
    if (speechDuration > maximumNarrationSeconds) {
      logStep(`locucion larga: ${speechDuration.toFixed(1)}s`);
      feedback = [`la locucion duro ${speechDuration.toFixed(1)} segundos y el maximo es ${maximumNarrationSeconds}; acorta cada escena sin perder el hilo`];
      continue;
    }
    const audioPath = path.join(workDir, 'voice.wav');
    const listPath = path.join(workDir, 'voice-list.txt');
    fs.writeFileSync(listPath, scenes.map((scene) => `file '${scene.wavPath.replace(/'/g, "'\\''")}'`).join('\n'), { mode: 0o600 });
    await runCommand('ffmpeg', ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', listPath, '-c', 'copy', audioPath]);
    return {
      hook: plan.hook,
      scenes: scenes.map((scene) => ({ ...scene, visual: withProtagonist(scene.visual, plan.protagonist) })),
      script,
      audioPath,
      speechDuration,
      audioDuration,
      scriptQuality: quality,
      scriptAttempt: attempt,
      scriptModel: scriptProvider === 'local' ? `ollama:${ollamaScriptModel}` : openaiScriptModel,
      voiceProvider: [...providers].join('+'),
      bibleReference: passage ? passage[0] : null,
      bibleReferenceInserted: referenceInserted,
      pinnedComment: plan.pinnedComment || '',
      sources: (facts || []).map((fact) => ({ title: fact.title, url: fact.url, source: fact.source })),
    };
  }
  const error = new Error(`No se obtuvo un guion valido y una locucion de ${minimumNarrationSeconds} a ${maximumNarrationSeconds} segundos despues de 5 intentos; no se generaron imagenes.`);
  error.code = 'SCRIPT_QUALITY_CHECK_FAILED';
  throw error;
}

function timingKey(value) {
  return String(value).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, '');
}

// Reparte los tiempos de Whisper sobre las palabras del guion (el texto correcto),
// escena por escena, proporcional a las letras. Sin Whisper, reparte de forma lineal.
function timeScriptWords(scenes, sttWords) {
  const timed = [];
  for (const scene of scenes) {
    const words = scene.narration.split(/\s+/).filter(Boolean);
    const lengths = words.map((word) => Math.max(1, timingKey(word).length));
    const total = lengths.reduce((sum, value) => sum + value, 0);
    const heard = (sttWords || [])
      .filter((word) => {
        const middle = (Number(word.start) + Number(word.end)) / 2;
        return middle >= scene.start - 0.1 && middle <= scene.end + 0.1;
      })
      .map((word) => ({ start: Number(word.start), end: Number(word.end), length: Math.max(1, timingKey(word.word).length) }));
    const heardTotal = heard.reduce((sum, word) => sum + word.length, 0);
    const timeAt = (fraction) => {
      if (!heard.length) return scene.start + fraction * (scene.speechEnd - scene.start);
      let target = fraction * heardTotal;
      for (const word of heard) {
        if (target <= word.length) return word.start + (target / word.length) * (word.end - word.start);
        target -= word.length;
      }
      return heard[heard.length - 1].end;
    };
    let consumed = 0;
    words.forEach((word, index) => {
      const start = timeAt(consumed / total);
      consumed += lengths[index];
      const end = timeAt(consumed / total);
      timed.push({ word, start, end: Math.max(end, start + 0.08) });
    });
  }
  for (let index = 1; index < timed.length; index += 1) {
    if (timed[index].start < timed[index - 1].start) timed[index].start = timed[index - 1].start;
  }
  return timed;
}

function assText(value) {
  return String(value).replace(/[{}\\]/g, '').trim();
}

function buildKaraokeEvents(timedWords) {
  const chunks = [];
  let current = [];
  for (const item of timedWords) {
    const candidate = [...current, item].map((entry) => entry.word).join(' ');
    if (current.length && (current.length >= 3 || candidate.length > 18)) {
      chunks.push(current);
      current = [];
    }
    current.push(item);
    if (/[.,;:?!]$/.test(item.word)) {
      chunks.push(current);
      current = [];
    }
  }
  if (current.length) chunks.push(current);
  const events = [];
  chunks.forEach((chunk, chunkIndex) => {
    const next = chunks[chunkIndex + 1];
    const lastEnd = chunk[chunk.length - 1].end;
    const chunkEnd = next && next[0].start - lastEnd < 0.6 ? next[0].start : lastEnd + 0.25;
    chunk.forEach((item, wordIndex) => {
      const start = wordIndex === 0 ? chunk[0].start : item.start;
      const end = wordIndex === chunk.length - 1 ? chunkEnd : chunk[wordIndex + 1].start;
      if (end - start < 0.02) return;
      const text = chunk.map((entry, index) => (
        index === wordIndex ? `{\\c&H00D7FF&}${assText(entry.word)}{\\c&HFFFFFF&}` : assText(entry.word)
      )).join(' ');
      events.push(`Dialogue: 1,${secondsToAssTime(start)},${secondsToAssTime(end)},Sub,,0,0,0,,${text}`);
    });
  });
  return events;
}

const imageReviewSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    matches: { type: 'boolean' },
    has_text: { type: 'boolean' },
    deformed: { type: 'boolean' },
    reason: { type: 'string' },
  },
  required: ['matches', 'has_text', 'deformed', 'reason'],
};

// El modelo local juzga cada imagen (tarea mas facil que escribir): ¿muestra lo pedido?
// ¿tiene letras o cuerpos deformes? Si falla la revision, la imagen se acepta igual.
async function reviewSceneImage(imagePath, scene) {
  const previewPath = `${imagePath}.review.jpg`;
  await runCommand('ffmpeg', ['-y', '-v', 'error', '-i', imagePath, '-vf', 'scale=448:-2', '-q:v', '4', previewPath]);
  const response = await fetch(`${ollamaBaseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: ollamaScriptModel,
      messages: [{
        role: 'user',
        content: [
          `Requested photo: "${scene.visual}"`,
          'Check this image. matches: true if it clearly shows the main subject and action requested (small differences are fine).',
          'has_text: true only if there are visible letters, words, captions or logos.',
          'deformed: true only for obvious anatomy errors (extra or missing fingers or limbs, melted faces).',
          'reason: one short sentence. Answer in JSON.',
        ].join('\n'),
        images: [fs.readFileSync(previewPath).toString('base64')],
      }],
      format: imageReviewSchema,
      think: false,
      stream: false,
      options: { temperature: 0, num_predict: 200 },
    }),
    signal: AbortSignal.timeout(3 * 60 * 1000),
  });
  fs.rmSync(previewPath, { force: true });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`Ollama vision HTTP ${response.status}`);
  const review = JSON.parse(payload.message?.content || '{}');
  return { ...review, passed: review.matches !== false && !review.has_text && !review.deformed };
}

const stockQueriesSchema = {
  type: 'object',
  properties: { queries: { type: 'array', items: { type: 'string' } } },
  required: ['queries'],
};
const stockFrameSchema = {
  type: 'object',
  properties: { shows: { type: 'string' }, has_text: { type: 'boolean' }, is_animation: { type: 'boolean' }, fits: { type: 'boolean' } },
  required: ['shows', 'has_text', 'is_animation', 'fits'],
};
// El modelo a veces describe un logo y aun asi lo aprueba: se descarta por la descripcion misma.
const stockTextPattern = /\b(logos?|text|letters?|words?|signs?|signage|brand(ed|s)?|watermarks?|captions?|writing|written)\b|['"“‘][^'"”’]{2,}['"”’]/i;
// video_type=film aun trae renders 3D e ilustraciones animadas.
const stockAnimationPattern = /\b(animation|animated|3d|render|rendering|cgi|illustration|cartoon|motion graphics?|loop(able)?|digital art)\b/i;
const stockCreaturePattern = /\b(insects?|mantis|bees?|animals?|bugs?|spiders?|butterfl(y|ies))\b/i;

async function askLocalJson(content, schema, images) {
  const response = await fetch(`${ollamaBaseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: ollamaScriptModel,
      messages: [{ role: 'user', content, ...(images ? { images } : {}) }],
      format: schema,
      think: false,
      stream: false,
      options: { temperature: 0, num_predict: 300 },
    }),
    signal: AbortSignal.timeout(3 * 60 * 1000),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`Ollama HTTP ${response.status}`);
  return JSON.parse(payload.message?.content || '{}');
}

// Clips de Pixabay ya usados en videos anteriores (metadata.json se conserva aunque se borre el mp4),
// para no repetir la misma toma de apoyo de un video a otro.
function previouslyUsedStockClipIds() {
  const ids = new Set();
  const videosDir = path.join(dataDir, 'generated-videos');
  for (const entry of fs.existsSync(videosDir) ? fs.readdirSync(videosDir, { withFileTypes: true }) : []) {
    if (!entry.isDirectory()) continue;
    try {
      const metadata = JSON.parse(fs.readFileSync(path.join(videosDir, entry.name, 'metadata.json'), 'utf8'));
      for (const clip of metadata.stock_clips || []) ids.add(clip.id);
    } catch {}
  }
  return ids;
}

// Busca en Pixabay un clip real que sirva de toma de apoyo (sin caras: detalles, manos, luz, lugares).
// La protagonista sigue siendo la imagen IA; si nada encaja de verdad, devuelve null y queda la imagen.
// trace (opcional) recibe el embudo de cada busqueda para diagnosticar por que no hubo clip.
async function findStockClip(scene, minSeconds, usedIds, workDir, trace = null) {
  const visual = scene.visual.split('. The person is')[0];
  const { queries = [] } = await askLocalJson([
    `Scene of a short video: "${visual}"`,
    'Give 4 different 1-3 word English search queries for REAL stock B-roll video clips (Pixabay) that would fit this moment.',
    'The first 3 go from specific to generic, about objects, hands or the place of the scene; the 4th is a calm light shot that works anywhere (sunlight window, light through leaves, sky clouds, candle flame).',
    'Use objects, close-up details, hands, light or places. NEVER words for people or their clothing (woman, man, person, girl, sweater, shirt, jeans, trousers, dress).',
    'Examples: "open bible pages", "praying hands", "sunlight window", "car steering wheel", "city street evening", "sunrise clouds". JSON.',
  ].join('\n'), stockQueriesSchema);
  const framePath = path.join(workDir, 'stock-review.jpg');
  const tinyPath = path.join(workDir, 'stock-review.mp4');
  let reviewed = 0;
  try {
    for (const query of queries.slice(0, 4)) {
      if (reviewed >= 10) break;
      const url = `https://pixabay.com/api/videos/?key=${pixabayApiKey}&q=${encodeURIComponent(query)}&per_page=40&safesearch=true&video_type=film`;
      const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      if (!response.ok) throw new Error(`Pixabay HTTP ${response.status}`);
      const { hits = [] } = await response.json();
      const words = query.toLowerCase().split(/\s+/)
        .filter((word) => word.length > 3 && !['close-up', 'closeup'].includes(word))
        .map((word) => word.replace(/(ing|s)$/, ''));
      const step = { query, hits: hits.length };
      let candidates = hits.filter((hit) => !usedIds.has(hit.id) && hit.duration >= minSeconds + 1.5);
      step.fresh = candidates.length;
      // 2560px o mas (o video vertical): al recortar a 9:16 casi no se pierde nitidez.
      candidates = candidates.filter((hit) => hit.videos.large.width >= 2560 || hit.videos.medium.height > hit.videos.medium.width);
      step.sharp = candidates.length;
      // "praying hands" trae mantis religiosas: sin bichos salvo que se pidan.
      candidates = candidates.filter((hit) => stockCreaturePattern.test(hit.tags) === stockCreaturePattern.test(query));
      candidates = candidates.filter((hit) => !stockAnimationPattern.test(hit.tags));
      candidates = candidates.filter((hit) => words.filter((word) => hit.tags.toLowerCase().includes(word)).length >= Math.ceil(words.length / 2));
      step.tagged = candidates.length;
      step.reviews = [];
      trace?.push(step);
      for (const hit of candidates.slice(0, 4)) {
        if (reviewed >= 10) break;
        reviewed += 1;
        // La miniatura de Pixabay es el primer cuadro (a veces negro): se revisa un cuadro del medio.
        const tiny = await fetch(hit.videos.tiny.url, { signal: AbortSignal.timeout(60_000) });
        if (!tiny.ok) continue;
        fs.writeFileSync(tinyPath, Buffer.from(await tiny.arrayBuffer()));
        await runCommand('ffmpeg', ['-y', '-v', 'error', '-ss', String(Math.min(3, hit.duration / 2)), '-i', tinyPath, '-frames:v', '1', '-vf', 'scale=448:-2', framePath]);
        const review = await askLocalJson([
          'Frame from a stock video. First describe in a few words what it literally shows.',
          `Then: fits = true if it shows "${query}" (or something very close) and would work as a mood B-roll shot for: "${visual}".`,
          'has_text: true if any logo, brand name, sign or readable words are visible.',
          'fits = false if it shows a specific place that clearly contradicts where the scene happens (e.g. beach, ocean, mountains or an aerial city view when the scene is inside an office, home or car).',
          'is_animation: true if it is an animation, 3D render or illustration (not real filmed footage).',
          'Animals or insects instead of people = false. Any logo or visible text = false. JSON.',
        ].join('\n'), stockFrameSchema, [fs.readFileSync(framePath).toString('base64')]);
        const ok = review.fits && !review.has_text && !review.is_animation && !stockTextPattern.test(review.shows || '');
        step.reviews.push({ id: hit.id, shows: review.shows, fits: review.fits, has_text: review.has_text, is_animation: review.is_animation, ok });
        if (ok) {
          const video = hit.videos.medium.height > hit.videos.medium.width ? hit.videos.medium : hit.videos.large;
          return { id: hit.id, query, url: video.url, pageURL: hit.pageURL, user: hit.user, duration: hit.duration, shows: review.shows };
        }
      }
    }
    return null;
  } finally {
    fs.rmSync(framePath, { force: true });
    fs.rmSync(tinyPath, { force: true });
  }
}

const shotMotions = ['zoomin', 'panup', 'zoomout', 'panright', 'pandown', 'panleft'];

function shotFilter(motion, frames) {
  const last = Math.max(1, frames - 1);
  const p = `(on/${last})`;
  const center = { x: 'iw/2-(iw/zoom/2)', y: 'ih/2-(ih/zoom/2)' };
  const motions = {
    zoomin: { z: `1+0.16*${p}`, ...center },
    zoomout: { z: `1.16-0.16*${p}`, ...center },
    panup: { z: '1.14', x: center.x, y: `(ih-ih/zoom)*(1-${p})` },
    pandown: { z: '1.14', x: center.x, y: `(ih-ih/zoom)*${p}` },
    panright: { z: '1.14', x: `(iw-iw/zoom)*${p}`, y: center.y },
    panleft: { z: '1.14', x: `(iw-iw/zoom)*(1-${p})`, y: center.y },
  };
  const m = motions[motion] || motions.zoomin;
  // Se trabaja a 2x para que el movimiento no tiemble al redondear pixeles.
  return [
    'scale=2160:3840:force_original_aspect_ratio=increase:flags=lanczos',
    'crop=2160:3840',
    `zoompan=z='${m.z}':x='${m.x}':y='${m.y}':d=${frames}:s=1080x1920:fps=${videoFps}`,
    'format=yuv420p',
  ].join(',');
}

// Z-Image no recuerda entre escenas: se repite el mismo aspecto donde aparece una persona.
function withProtagonist(visual, protagonist) {
  if (!protagonist || !/\b(woman|man|person|girl|boy|she|he|her|his|lady|guy|someone|protagonist)\b/i.test(visual)) return visual;
  return `${visual} The person is ${protagonist}.`;
}

function sceneImagePrompt(destination, scene) {
  const style = destination.id === 'religioso'
    ? 'Photorealistic vertical photograph, warm natural light, soft golden tones, hopeful and peaceful mood, shallow depth of field, rich detail, cinematic color grading.'
    : 'Photorealistic vertical photograph, cinematic lighting, vibrant movie-night colors, fun and dramatic mood, rich detail, cinematic color grading.';
  // Estas palabras hacen que Z-Image dibuje letras (dialogos, carteles, subtitulos).
  const visual = scene.visual
    .replace(/\b(dialogues?|subtitles?|captions?|quotes?|quotation|speech bubbles?|posters?|signs?|signboards?|billboards?|banners?|labels?|headlines?|newspapers?|text|words|letters|lyrics)\b/gi, '')
    .replace(/\s+([,.])/g, '$1')
    .replace(/\s{2,}/g, ' ');
  return `${visual} ${style} Clean image without any text, letters, captions, logos or watermark; no famous people.`;
}

async function probeMediaDuration(file) {
  const probe = await runCommand('ffprobe', [
    '-v', 'error',
    '-show_entries', 'format=duration',
    '-of', 'default=nw=1:nk=1',
    file,
  ]);
  const duration = Number(probe.stdout.trim());
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('No se pudo medir la duracion del audio.');
  return duration;
}

async function generateOpenAiImage(prompt) {
  if (!openaiApiKey) {
    throw new Error('OPENAI_API_KEY is not configured');
  }
  assertAllowedText(prompt);
  const response = await fetch('https://api.openai.com/v1/images/generations', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${openaiApiKey}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: 'gpt-image-1',
      prompt,
      size: '1024x1536',
      quality: 'high',
      output_format: 'png',
    }),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const providerCode = payload.error?.code || `HTTP_${response.status}`;
    setServiceStatus('media_provider', 'blocked', { code: providerCode });
    const error = new Error(
      providerCode === 'billing_hard_limit_reached'
        ? 'Proveedor multimedia bloqueado por limite de facturacion.'
        : `Proveedor multimedia no disponible (${providerCode}).`,
    );
    error.code = providerCode;
    throw error;
  }
  const b64 = payload.data?.[0]?.b64_json;
  if (!b64) {
    throw new Error('OpenAI image generation did not return b64_json');
  }
  setServiceStatus('media_provider', 'ready');
  return Buffer.from(b64, 'base64');
}

function parseVideoCommand(command) {
  const normalized = String(command || '').toUpperCase();
  const destinationId = resolveDestination(normalized) || (normalized.includes('VIDEO') ? 'religioso' : null);
  const ideaIndex = Math.max(0, Math.min(2, Number(normalized.match(/\b([123])\b/)?.[1] || '1') - 1));
  const plan = buildMultiplatformPlan();
  const destination = plan.destinations.find((item) => item.id === destinationId);
  if (!destination) {
    throw new Error('Destino de video no reconocido. Usa APROBAR REEL ESFERACLICK 1 o APROBAR VIDEO RELIGIOSO 1.');
  }
  const facebook = facebookDestinations[destination.id];
  const idea = polishSpanishText(destination.videoIdeas[ideaIndex]);
  assertAllowedText(idea, destination.caption);
  return {
    plan,
    destination,
    facebook,
    idea,
    ideaIndex,
    contentKey: normalizeContentKey(idea),
    contentId: contentItemId('VID'),
  };
}

function videoGenerationContext(destinationId, contentKey) {
  const related = generatedVideoCandidates(destinationId)
    .filter((item) => item.metadata?.contentKey === contentKey);
  const superseded = related.find((item) => (
    item.metadata?.rejected_at || findContentItem(item.metadata?.contentId)?.status === 'rejected'
  ));
  return {
    generationVersion: related.length + 1,
    supersedesContentId: superseded?.metadata?.contentId || null,
  };
}

// ----- Fotos reales de famosos (2026-12-07) -----
// En Fans Peliculas, si una escena nombra con nombre y apellido a un famoso, se usa su foto real de
// Wikimedia Commons con licencia libre (CC0, CC BY, CC BY-SA o dominio publico) y el credito va en la descripcion.
// Nunca se dibujan caras de famosos con IA. Los personajes (un solo nombre) siguen con imagenes de IA.
const realPhotosCachePath = path.join(dataDir, 'real-photos-cache.json');
const wikimediaHeaders = { 'user-agent': 'ContentCreator/1.0 (self-hosted video tool)' };
const realPersonPattern = /\b([A-ZÁÉÍÓÚÑ][a-záéíóúñü]+(?:\s+(?:de\s+la\s+|de\s+|del\s+)?[A-ZÁÉÍÓÚÑ][a-záéíóúñü]+){1,2})\b/g;
const showBusinessPattern = /actor|actriz|cantante|presentador|presentadora|modelo|comediante|humorista|influencer|youtuber|personalidad|periodista|productor|productora|rapero|rapera|m[uú]sico|compositor|compositora|bailar[ií]n|locutor|locutora|showman|celebridad|actress|singer|television|televisi[oó]n/i;
// Wikimedia limita a los clientes que piden muy seguido: pausa entre consultas y un reintento.
async function wikimediaJson(url) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, attempt ? 8000 : 1200));
    const response = await fetch(url, { headers: wikimediaHeaders, signal: AbortSignal.timeout(20_000) });
    const text = await response.text();
    try { return JSON.parse(text); } catch { if (attempt) throw new Error(`Wikimedia: ${text.slice(0, 60)}`); }
  }
  return {};
}
const freeLicensePattern = /^(cc0|cc[ -]by(-sa)?([ -][\d.]+)?|public domain|pd\b|dominio p[uú]blico)/i;

async function findRealPersonPhoto(name) {
  const cache = readJson(realPhotosCachePath, {});
  const key = normalizeContentKey(name);
  if (key in cache && Date.now() - Date.parse(cache[key].checked_at || 0) < 30 * 86_400_000) return cache[key].photo || null;
  let photo = null;
  try {
    const search = await wikimediaJson(`https://www.wikidata.org/w/api.php?${new URLSearchParams({ action: 'wbsearchentities', search: name, language: 'es', uselang: 'es', type: 'item', limit: '3', format: 'json' })}`);
    const candidates = (search.search || []).filter((item) => normalizeContentKey(item.label || '') === key && showBusinessPattern.test(item.description || ''));
    if (candidates.length) {
      const entities = (await wikimediaJson(`https://www.wikidata.org/w/api.php?${new URLSearchParams({ action: 'wbgetentities', ids: candidates.map((item) => item.id).join('|'), props: 'claims', format: 'json' })}`)).entities || {};
      for (const item of candidates) {
        const claims = entities[item.id]?.claims || {};
        const human = (claims.P31 || []).some((claim) => claim.mainsnak?.datavalue?.value?.id === 'Q5');
        const file = claims.P18?.[0]?.mainsnak?.datavalue?.value;
        if (!human || !file) continue;
        const info = await wikimediaJson(`https://commons.wikimedia.org/w/api.php?${new URLSearchParams({ action: 'query', titles: `File:${file}`, prop: 'imageinfo', iiprop: 'url|extmetadata', iiurlwidth: '1080', format: 'json' })}`);
        const image = Object.values(info.query?.pages || {})[0]?.imageinfo?.[0];
        const meta = image?.extmetadata || {};
        const license = String(meta.LicenseShortName?.value || '').trim();
        if (!image?.thumburl || !freeLicensePattern.test(license)) continue;
        const author = String(meta.Artist?.value || 'autor desconocido').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);
        photo = { name, wikidata: item.id, file, url: image.thumburl, page: image.descriptionurl, license, author };
        break;
      }
    }
  } catch (error) {
    console.warn(`[fotos] ${name}: ${error.message}`);
    return null;
  }
  writeJson(realPhotosCachePath, { ...readJson(realPhotosCachePath, {}), [key]: { photo, checked_at: new Date().toISOString() } });
  return photo;
}

// Reemplaza la imagen de IA de hasta 2 escenas (personas distintas) por la foto real, sobre fondo difuminado.
async function applyRealPhotos(scenes, workDir) {
  const used = [];
  for (const [index, scene] of scenes.entries()) {
    if (used.length >= 2) break;
    // "Según Daniela Romo" captura 3 palabras: se prueban tambien los tramos de 2 y 3 palabras seguidas.
    const names = [...new Set([...String(scene.narration || '').matchAll(realPersonPattern)].flatMap((match) => {
      const words = match[1].split(/\s+/);
      const spans = [match[1]];
      for (let size = 3; size >= 2; size -= 1) {
        for (let start = 0; start + size <= words.length; start += 1) spans.push(words.slice(start, start + size).join(' '));
      }
      return spans.filter((span) => /^[A-ZÁÉÍÓÚÑ]/.test(span.split(/\s+/).pop()));
    }))].filter((name) => !used.some((item) => item.name === name)).slice(0, 6);
    for (const name of names) {
      const photo = await findRealPersonPhoto(name);
      if (!photo) continue;
      try {
        const download = await fetch(photo.url, { headers: wikimediaHeaders, signal: AbortSignal.timeout(60_000) });
        if (!download.ok) throw new Error(`HTTP ${download.status}`);
        const source = path.join(workDir, `real-photo-${index + 1}.jpg`);
        fs.writeFileSync(source, Buffer.from(await download.arrayBuffer()), { mode: 0o600 });
        const [width, height] = localVideoImageSize.split('x').map(Number);
        fs.renameSync(scene.imagePath, scene.imagePath.replace(/\.png$/, '-ai.png'));
        await runCommand('ffmpeg', ['-y', '-v', 'error', '-i', source, '-filter_complex',
          `[0:v]split[a][b];[a]scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},boxblur=20:2,eq=brightness=-0.2[bg];`
          + `[b]scale=${Math.round(width * 0.94)}:${Math.round(height * 0.72)}:force_original_aspect_ratio=decrease[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2-40`,
          '-frames:v', '1', scene.imagePath]);
        fs.rmSync(source, { force: true });
        scene.realPhoto = photo;
        used.push(photo);
        logStep(`escena ${index + 1}: foto real de ${name} (${photo.license}, Wikimedia Commons)`);
        break;
      } catch (error) {
        logStep(`foto real de ${name} no disponible: ${error.message}`);
        const aiPath = scene.imagePath.replace(/\.png$/, '-ai.png');
        if (fs.existsSync(aiPath) && !fs.existsSync(scene.imagePath)) fs.renameSync(aiPath, scene.imagePath);
      }
    }
  }
  return used;
}

async function renderAutomatedVideo({
  destination,
  facebook,
  idea,
  ideaIndex,
  contentId,
  contentKey,
  generationVersion = 1,
  supersedesContentId = null,
  test = false,
  forceLocal = false,
  forceElevenLabs = false,
  cinematicLook = studioSettings().cinematicLook,
  // En peliculas los clips de stock quedaban de relleno (nubes, luz): solo se usan en Vida con Dios.
  realClips = studioSettings().realClips && realClipsDestinations.includes(destination.id),
}) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
  const slug = `auto-${stamp}-${destination.id}-${ideaIndex + 1}`.replace(/[^a-z0-9-]+/g, '-');
  // Las pruebas van a otra carpeta para no entrar en la cola de aprobacion.
  const videosDir = path.join(dataDir, test ? 'test-videos' : 'generated-videos');
  const workDir = path.join(videosDir, slug);
  fs.mkdirSync(workDir, { recursive: true });
  const assPath = path.join(workDir, 'subs.ass');
  const concatPath = path.join(workDir, 'concat.txt');
  const metaPath = path.join(workDir, 'metadata.json');
  const outputName = `${slug}.mp4`;
  const outputPath = path.join(videosDir, outputName);
  const startedAt = Date.now();
  logStep(`inicio ${slug}: ${idea}`);

  const narration = await generateQualifiedVideoPlan({
    destination,
    idea,
    generationVersion,
    workDir,
    forceLocal,
    test,
    forceElevenLabs,
  });
  const { script, scenes, speechDuration, audioPath } = narration;
  const videoFormat = videoFormatFor(destination.id);
  const duration = Math.max(videoFormat.minSeconds, Math.ceil((narration.audioDuration + 0.6) * 10) / 10);

  logStep('sincronizando subtitulos');
  let sttWords = [];
  let subtitleTiming = 'whisper';
  try {
    sttWords = (await withAiProvider(
      'subtitulos',
      { forceLocal },
      () => transcribeWordsLocal(fs.readFileSync(audioPath)),
      () => transcribeWordsOpenai(fs.readFileSync(audioPath)),
    )).value;
  } catch (error) {
    subtitleTiming = 'proporcional';
    logStep(`sin marcas de tiempo (${error.message}); subtitulos proporcionales`);
  }
  const timedWords = timeScriptWords(scenes, sttWords);
  const title = polishSpanishText(idea);
  const hook = narration.hook || title;
  const displayBrand = displayBrandForDestination(destination);
  fs.writeFileSync(assPath, `[Script Info]
ScriptType: v4.00+
PlayResX: 1080
PlayResY: 1920
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Sub,DejaVu Sans,84,&H00FFFFFF,&H000000FF,&H00000000,&H64000000,1,0,0,0,100,100,0,0,1,7,3,2,70,70,560,1
Style: Hook,DejaVu Sans,76,&H00FFFFFF,&H000000FF,&H00000000,&H50000000,1,0,0,0,100,100,0,0,3,22,0,8,80,80,170,1
Style: Brand,DejaVu Sans,36,&H00FFFFFF,&H000000FF,&H00000000,&H78000000,1,0,0,0,100,100,0,0,3,10,0,7,50,50,70,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 2,${secondsToAssTime(0)},${secondsToAssTime(duration)},Brand,,0,0,0,,${assText(displayBrand)}
Dialogue: 2,${secondsToAssTime(0)},${secondsToAssTime(3.2)},Hook,,0,0,0,,{\\fad(150,250)}${wrapSubtitle(assText(hook), 20)}
${buildKaraokeEvents(timedWords).join('\n')}
`, { mode: 0o600 });

  // Una imagen por escena; las escenas largas se dividen en dos tomas con movimientos distintos.
  const shots = [];
  scenes.forEach((scene, index) => {
    const start = scene.start;
    const end = index === scenes.length - 1 ? duration : scene.end;
    if (end - start > 7) {
      const middle = (start + end) / 2;
      shots.push({ scene: index, start, end: middle }, { scene: index, start: middle, end });
    } else {
      shots.push({ scene: index, start, end });
    }
  });
  const imageProviders = new Set();
  const sceneFiles = [];
  for (const [index, scene] of scenes.entries()) {
    const imagePath = path.join(workDir, `scene-${index + 1}.png`);
    if (!fs.existsSync(imagePath)) {
      logStep(`imagen ${index + 1}/${scenes.length}`);
      const { value: image, provider } = await generateImage(sceneImagePrompt(destination, scene), {
        size: localVideoImageSize,
        forceLocal,
      });
      imageProviders.add(provider);
      fs.writeFileSync(imagePath, image, { mode: 0o600 });
    }
    scene.imagePath = imagePath;
  }
  // Revision visual: cada imagen rechazada se regenera y se vuelve a revisar (hasta 2 veces por imagen,
  // 5 por video). Si aun asi tiene letras, se reutiliza la imagen aprobada de la escena anterior.
  const imageReviews = [];
  if (imageProviders.has('local')) {
    let regenerations = 0;
    let reviewAvailable = true;
    for (const [index, scene] of scenes.entries()) {
      if (!reviewAvailable) break;
      for (let round = 0; ; round += 1) {
        let review;
        try {
          review = await reviewSceneImage(scene.imagePath, scene);
        } catch (error) {
          logStep(`revision de imagen ${index + 1} no disponible: ${error.message}`);
          reviewAvailable = false;
          break;
        }
        imageReviews.push({ scene: index + 1, round, ...review });
        if (review.passed) break;
        if (round >= 2 || regenerations >= 5) {
          const previous = scenes.slice(0, index).reverse().find((item) => item.reviewPassed);
          if (review.has_text && previous) {
            logStep(`imagen ${index + 1} sigue con letras; se reutiliza la de la escena ${scenes.indexOf(previous) + 1}`);
            fs.copyFileSync(previous.imagePath, scene.imagePath);
          }
          break;
        }
        regenerations += 1;
        logStep(`imagen ${index + 1} rechazada (${review.reason}); regenerando`);
        const { value: image } = await generateImage(sceneImagePrompt(destination, scene), { size: localVideoImageSize, forceLocal });
        fs.renameSync(scene.imagePath, scene.imagePath.replace(/\.png$/, `-rejected-${round + 1}.png`));
        fs.writeFileSync(scene.imagePath, image, { mode: 0o600 });
      }
      scene.reviewPassed = imageReviews.some((review) => review.scene === index + 1 && review.passed);
    }
  }
  const realPhotos = destination.id === 'fanspeliculas' && studioSettings().realPhotos !== false
    ? await applyRealPhotos(scenes, workDir).catch((error) => { logStep(`fotos reales no disponibles: ${error.message}`); return []; })
    : [];
  // Clips reales: la segunda toma de cada escena larga puede ser un clip de Pixabay (toma de apoyo).
  const stockClips = [];
  if (realClips && pixabayApiKey) {
    const usedIds = previouslyUsedStockClipIds();
    for (const [index, shot] of shots.entries()) {
      if (stockClips.length >= 6 || shots[index - 1]?.scene !== shot.scene) continue;
      logStep(`buscando clip real para la escena ${shot.scene + 1}`);
      try {
        const clip = await findStockClip(scenes[shot.scene], shot.end - shot.start, usedIds, workDir);
        if (!clip) continue;
        const sourcePath = path.join(workDir, `stock-${clip.id}.mp4`);
        const download = await fetch(clip.url, { signal: AbortSignal.timeout(3 * 60 * 1000) });
        if (!download.ok) throw new Error(`descarga HTTP ${download.status}`);
        fs.writeFileSync(sourcePath, Buffer.from(await download.arrayBuffer()), { mode: 0o600 });
        usedIds.add(clip.id);
        shot.stockPath = sourcePath;
        stockClips.push({ scene: shot.scene + 1, id: clip.id, query: clip.query, shows: clip.shows, page_url: clip.pageURL, user: clip.user });
        logStep(`escena ${shot.scene + 1}: clip real "${clip.query}" (${clip.pageURL})`);
      } catch (error) {
        logStep(`clip real no disponible para la escena ${shot.scene + 1}: ${error.message}`);
      }
    }
  } else if (realClips) {
    logStep('clips reales activados pero falta PIXABAY_API_KEY; se usan solo imagenes');
  }
  logStep(`animando ${shots.length} tomas`);
  for (const [index, shot] of shots.entries()) {
    const frames = Math.max(2, Math.round(shot.end * videoFps) - Math.round(shot.start * videoFps));
    const clipPath = path.join(workDir, `shot-${String(index + 1).padStart(2, '0')}.mp4`);
    const input = shot.stockPath
      ? ['-ss', '1', '-i', shot.stockPath, '-vf', `scale=1080:1920:force_original_aspect_ratio=increase:flags=lanczos,crop=1080:1920,fps=${videoFps},format=yuv420p`]
      : ['-i', scenes[shot.scene].imagePath, '-vf', shotFilter(shotMotions[index % shotMotions.length], frames)];
    await runCommand('ffmpeg', [
      '-y', '-v', 'error',
      ...input,
      '-frames:v', String(frames),
      '-an',
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-crf', '18',
      '-r', String(videoFps),
      '-pix_fmt', 'yuv420p',
      clipPath,
    ]);
    sceneFiles.push(clipPath);
  }
  fs.writeFileSync(
    concatPath,
    sceneFiles.map((file) => `file '${file.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n'),
    { mode: 0o600 },
  );
  const baseVideoPath = path.join(workDir, 'visual.mp4');
  await runCommand('ffmpeg', ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', concatPath, '-c', 'copy', baseVideoPath]);

  logStep('montaje final');
  // El look va antes de los subtitulos para que el texto no tiemble ni tenga grano.
  const filter = [
    ...(cinematicLook ? [cinematicLookFilter] : []),
    `ass=${ffmpegPath(assPath)}`,
    'fade=t=in:st=0:d=0.25',
    `fade=t=out:st=${(duration - 0.4).toFixed(2)}:d=0.4`,
    'format=yuv420p',
  ].join(',');
  await runCommand('ffmpeg', [
    '-y', '-v', 'error',
    '-i', baseVideoPath,
    '-i', audioPath,
    '-vf', filter,
    '-c:v', 'libx264',
    '-preset', 'medium',
    '-crf', '20',
    '-maxrate', '4M',
    '-bufsize', '8M',
    '-pix_fmt', 'yuv420p',
    '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11',
    '-c:a', 'aac',
    '-ar', '48000',
    '-ac', '2',
    '-b:a', '192k',
    '-movflags', '+faststart',
    '-t', String(duration),
    outputPath,
  ]);

  const qualityProbe = await runCommand('ffprobe', [
    '-v', 'error',
    '-show_entries', 'stream=codec_type,width,height,r_frame_rate,duration',
    '-show_entries', 'format=duration,size',
    '-of', 'json',
    outputPath,
  ]);
  const quality = JSON.parse(qualityProbe.stdout || '{}');
  const videoStream = quality.streams?.find((stream) => stream.codec_type === 'video') || {};
  const outputDuration = Number(quality.format?.duration || 0);
  const outputSize = Number(quality.format?.size || 0);
  const trailingSilence = Math.max(0, outputDuration - speechDuration);
  if (
    videoStream.width !== 1080
    || videoStream.height !== 1920
    || outputDuration < videoFormat.minSeconds
    || speechDuration < videoFormat.minSeconds
    || trailingSilence > 2
    || outputSize < 500_000
  ) {
    const error = new Error('El MP4 no supero el control tecnico de calidad.');
    error.code = 'VIDEO_QUALITY_CHECK_FAILED';
    throw error;
  }

  const result = {
    contentId,
    fileName: outputName,
    video_url: test ? null : `${appBaseUrl}/media/video/${outputName}`,
    title,
    hook,
    description: polishSpanishText(`${idea}\n\n${destination.caption}`)
      + (narration.sources?.length ? `\n\nFuentes: ${[...new Set(narration.sources.map((source) => source.source))].slice(0, 4).join(', ')}` : '')
      + (realPhotos.length ? `\n\nFotos: ${realPhotos.map((photo) => `${photo.name} por ${photo.author} (${photo.license}, Wikimedia Commons)`).join('; ')}.` : ''),
    real_photos: realPhotos,
    pinned_comment: narration.pinnedComment || null,
    sources: narration.sources || [],
    script,
    scenes: scenes.map((scene) => ({
      narration: scene.narration,
      visual: scene.visual,
      start: Number(scene.start.toFixed(2)),
      end: Number(scene.end.toFixed(2)),
    })),
    duration,
    speech_duration: speechDuration,
    trailing_silence: trailingSilence,
    script_model: narration.scriptModel,
    script_attempt: narration.scriptAttempt,
    script_quality: narration.scriptQuality,
    ai_providers: {
      script: narration.scriptModel,
      voice: narration.voiceProvider,
      images: [...imageProviders].join('+') || 'cache',
      subtitles: subtitleTiming,
    },
    bible_reference: narration.bibleReference,
    bible_reference_inserted: narration.bibleReferenceInserted,
    image_reviews: imageReviews,
    cinematic_look: cinematicLook,
    stock_clips: stockClips,
    render_seconds: Math.round((Date.now() - startedAt) / 1000),
    generation_version: generationVersion,
    supersedes_content_id: supersedesContentId,
    destinationId: destination.id,
    destination: destination.destination,
    idea,
    ideaIndex,
    contentKey,
    displayBrand,
    facebookPageId: facebook?.pageId || null,
    facebookPageName: facebook?.pageName || null,
    youtubeChannelKey: destination.youtubeChannelKey || null,
    youtubeChannelLabel: destination.youtubeChannelKey ? youtubeChannels[destination.youtubeChannelKey]?.label : null,
    shouldPublishYouTube: Boolean(destination.youtubeChannelKey),
    tiktokEligibleDuration: duration >= 61,
    video_format: videoFormat.preset,
    quality: {
      width: videoStream.width,
      height: videoStream.height,
      frame_rate: videoStream.r_frame_rate,
      duration: outputDuration,
      speech_duration: speechDuration,
      trailing_silence: trailingSilence,
      bytes: outputSize,
      passed: true,
    },
    visual_engine: `scene-matched-${imageProviders.has('openai') ? 'mixed' : 'zimage'}-kenburns-karaoke-v3`,
    style_version: 3,
    test,
    telegram_send_allowed: !test,
  };
  writeJson(metaPath, result);
  // Los intermedios pesan ~60 MB por video; se conservan las imagenes, el guion y la voz final.
  for (const file of [...sceneFiles, baseVideoPath, concatPath, ...scenes.map((scene) => scene.wavPath), ...shots.map((shot) => shot.stockPath).filter(Boolean)]) {
    fs.rmSync(file, { force: true });
  }
  logStep(`listo ${outputName} en ${result.render_seconds}s`);
  if (test) return result;
  appendContentHistory({
    type: 'video_preview_generated',
    contentId,
    destinationId: destination.id,
    idea,
    ideaIndex,
    title,
    fileName: outputName,
  });
  upsertContentItem({
    contentId,
    type: 'video',
    status: 'preview_ready',
    destinationId: destination.id,
    destination: destination.destination,
    idea,
    contentKey,
    ideaIndex,
    fileName: outputName,
    video_url: result.video_url,
    description: result.description,
    quality: result.quality,
    script: result.script,
    speech_duration: result.speech_duration,
    script_model: result.script_model,
    script_quality: result.script_quality,
    generation_version: result.generation_version,
    supersedes_content_id: result.supersedes_content_id,
    facebookPageId: result.facebookPageId,
    youtubeChannelKey: result.youtubeChannelKey,
    tiktokManual: result.destinationId === 'religioso',
  });
  return result;
}

// aiGenerated: Meta exige la etiqueta "Hecho con IA" en video realista hecho con IA; sin ella deja de recomendar el Reel.
// Todo lo nuestro es IA salvo los clips de Alofoke (video real).
async function publishFacebookReel({ pageId, videoUrl, description, scheduledPublishTime = null, aiGenerated = true }) {
  if (!facebookPublishingEnabled) {
    return { skipped: true, reason: 'Facebook deshabilitado temporalmente.' };
  }
  if (!pageId) return { skipped: true, reason: 'Este canal no tiene pagina de Facebook elegida (Studio > Ajustes).' };
  try {
    const response = await fetch(`${facebookRewardsBaseUrl}/internal/contentcreator/facebook-reel`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-internal-token': internalToken,
      },
      body: JSON.stringify({ pageId, videoUrl: String(videoUrl || '').replace(appBaseUrl, facebookVideoBaseUrl), description, scheduledPublishTime, aiGenerated }),
      signal: AbortSignal.timeout(10 * 60 * 1000),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || payload.ok === false) {
      return { ok: false, error: payload.error || `Facebook Reel failed: ${response.status}` };
    }
    return payload;
  } catch (error) {
    return { ok: false, error: `Facebook no respondio: ${error.message}` };
  }
}

// Pagina de Facebook de cada canal: la elegida en Studio > Ajustes; si no, la de facebookDestinations.
// Hasta que termine La Casa de Alofoke 3, EsferaClick publica solo clips reales de Alofoke:
// las novelas hechas con IA rinden poco ahi y cada Reel IA marcado baja la calidad de la pagina.
const facebookPausedUntil = { fanspeliculas: '2027-01-03T04:00:00Z' };

function facebookPageFor(destinationId) {
  const pausedUntil = studioSettings().facebookPausedUntil?.[destinationId] ?? facebookPausedUntil[destinationId];
  if (pausedUntil && Date.now() < Date.parse(pausedUntil)) return null;
  const chosen = studioSettings().facebookPages?.[destinationId];
  if (chosen === '') return null;
  const pageId = chosen || facebookDestinations[destinationId]?.pageId
    || (destinationId === 'alofoke' ? facebookDestinations.esferaclick.pageId : null);
  if (!pageId) return null;
  const known = Object.values(facebookDestinations).find((item) => item.pageId === pageId);
  return { pageId, pageName: known?.pageName || pageId };
}

async function facebookConnectedPages() {
  try {
    const response = await fetch(`${facebookRewardsBaseUrl}/internal/contentcreator/facebook-pages`, {
      headers: { 'x-internal-token': internalToken },
      signal: AbortSignal.timeout(10_000),
    });
    const payload = await response.json();
    return (payload.pages || []).map((page) => ({ pageId: page.pageId, name: page.name }));
  } catch {
    return [];
  }
}

async function produceAndPublishVideo(command, { publish = false, source = 'telegram', customIdea = null } = {}) {
  const parsed = parseVideoCommand(command);
  if (customIdea) applyCustomIdea(parsed, customIdea);
  if (!parsed.destination.youtubeChannelKey) {
    throw new Error('Este destino no tiene canal de YouTube/TikTok habilitado temporalmente.');
  }
  const existingPreview = !publish
    ? pendingPreviewForContentKey(parsed.destination.id, parsed.contentKey)
    : null;
  let lockFile = null;
  let video = existingPreview?.metadata || null;
  if (!video) {
    lockFile = acquireGenerationLock(parsed.destination.id, parsed.contentKey);
    try {
      const previewAfterLock = pendingPreviewForContentKey(parsed.destination.id, parsed.contentKey);
      if (previewAfterLock) {
        video = previewAfterLock.metadata;
      } else {
        const generationContext = videoGenerationContext(parsed.destination.id, parsed.contentKey);
        video = await runVideoJob(
          source,
          `${parsed.destination.id}: ${parsed.idea}`,
          () => renderAutomatedVideo({ ...parsed, ...generationContext }),
        );
      }
    } finally {
      releaseGenerationLock(lockFile);
    }
  }
  const shouldSendTelegramVideo = !video.telegram_sent_at && !isRejectedVideoCandidate({ metadata: video });
  let facebook = { skipped: true, reason: 'Facebook deshabilitado temporalmente.' };
  let youtube = { skipped: true, reason: 'Preview generado; YouTube no se publica hasta confirmar calidad del video.' };
  if (publish) {
    facebook = await publishFacebookReel({
      pageId: facebookPageFor(video.destinationId)?.pageId,
      videoUrl: video.video_url,
      description: video.description,
    });
  }
  if (publish && video.shouldPublishYouTube) {
    try {
      youtube = await uploadYouTubeVideo({
        fileName: video.fileName,
        title: video.title,
        description: video.description,
        privacyStatus: 'private',
        tags: ['Fe', 'Dios', 'Oracion', 'Devocional', 'Cristianos', 'Shorts'],
        channelKey: video.youtubeChannelKey || defaultYouTubeChannelKey,
      });
    } catch (error) {
      youtube = {
        ok: false,
        error: error.message,
        code: error.code || 'YOUTUBE_UPLOAD_FAILED',
        reconnect_url: error.reconnect_url,
      };
    }
  }
  return {
    ok: true,
    mode: publish ? 'published' : (existingPreview ? 'preview_existing' : 'preview'),
    video,
    contentId: video.contentId,
    approval_command: `APROBAR ${video.contentId}`,
    rejection_command: `RECHAZAR ${video.contentId}`,
    facebook,
    youtube,
    telegram: {
      send_video: shouldSendTelegramVideo,
      reason: shouldSendTelegramVideo
        ? 'Enviar MP4 de preview a Telegram.'
        : 'Preview ya enviado anteriormente a Telegram; no se reenvia para evitar duplicados.',
    },
    tiktok: {
      manual_required: video.destinationId === 'religioso',
      reason: video.destinationId === 'religioso'
        ? 'Vida con Dios es la unica cuenta con TikTok; se envia MP4 para carga manual.'
        : 'Este destino no tiene cuenta TikTok configurada.',
    },
  };
}

function generatedVideoForApproval(command) {
  const contentId = contentIdFromCommand(command, 'VID');
  if (contentId && findContentItem(contentId)?.status === 'published') {
    const done = generatedVideoForContentId(contentId);
    if (done && publishedOk(done.metadata?.publish_result)) throw new Error(`El video ${contentId} ya esta publicado.`);
  }
  if (contentId) {
    const exact = generatedVideoForContentId(contentId);
    if (!exact) throw new Error(`No existe un preview con ID ${contentId}.`);
    return exact;
  }
  const destinationId = resolveDestination(command);
  if (!destinationId) {
    throw new Error('La aprobacion necesita el ID exacto mostrado junto al preview.');
  }
  const candidates = generatedVideoCandidates(destinationId)
    .filter((item) => (
      isReviewableVideoCandidate(item)
      && !item.metadata?.published_at
      && !item.metadata?.rejected_at
    ));
  if (candidates.length !== 1) {
    throw new Error(`Hay ${candidates.length} previews pendientes para ${destinationId}. Usa APROBAR VID-... con el ID exacto.`);
  }
  return candidates[0];
}

function publishedOk(entry) {
  return Boolean(entry?.youtube?.ok || entry?.facebook?.ok);
}

function youtubeTagsFor(destinationId) {
  return destinationId === 'religioso'
    ? ['Fe', 'Dios', 'Oración', 'Devocional', 'Cristianos', 'Shorts']
    : ['Farándula', 'Novelas', 'Novelas turcas', 'Telenovelas', 'Farándula dominicana', 'Shorts'];
}

function cleanPublishOptions(options = {}) {
  const clean = {};
  if (['public', 'unlisted', 'private'].includes(options.privacyStatus)) clean.privacyStatus = options.privacyStatus;
  const title = String(options.title || '').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim();
  if (title) clean.title = title.slice(0, 100);
  const description = String(options.description || '').replace(/[<>]/g, '').trim();
  if (description) clean.description = description.slice(0, 4900);
  if (Array.isArray(options.tags)) {
    clean.tags = options.tags.map((tag) => String(tag).replace(/[<>,#]/g, '').trim()).filter(Boolean).slice(0, 15);
  }
  return clean;
}

async function publishGeneratedVideo(command, options = {}) {
  const selected = generatedVideoForApproval(command);
  const overrides = cleanPublishOptions(options);
  const video = { ...(selected.metadata || {}), ...('title' in overrides ? { title: overrides.title } : {}), ...('description' in overrides ? { description: overrides.description } : {}) };
  if (!video.fileName || !video.video_url) {
    throw new Error('El preview seleccionado no tiene metadata completa para publicar.');
  }
  if (video.rejected_at) {
    throw new Error(`El contenido ${video.contentId} fue rechazado y no se puede publicar.`);
  }
  if (!video.published_at && video.contentKey) {
    const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const repeatedPublication = readContentItems().find((item) => (
      item.contentId !== video.contentId
      && item.contentKey === video.contentKey
      && item.status === 'published'
      && Date.parse(item.published_at || '') >= cutoff
    ));
    if (repeatedPublication) {
      throw new Error(`El tema ya fue publicado con ${repeatedPublication.contentId} dentro de los ultimos 7 dias.`);
    }
  }

  const videoPublishLog = readJson(videoPublishLogPath, []);
  const existing = videoPublishLog.find((entry) => entry.fileName === video.fileName && entry.mode === 'published' && publishedOk(entry));
  if (existing) {
    return {
      ok: true,
      mode: 'already_published',
      video,
      facebook: existing.facebook || { skipped: true, reason: 'Ya publicado anteriormente.' },
      youtube: existing.youtube || { skipped: true, reason: 'Ya publicado anteriormente.' },
      tiktok: {
        manual_required: true,
        reason: 'TikTok API pendiente de aprobacion Content Posting API; usa el MP4 enviado por Telegram.',
      },
    };
  }

  const facebookPage = facebookPageFor(video.destinationId);
  // Semana programada: el Reel ya quedo programado en Meta al aprobarlo.
  const facebook = video.compilation
    ? { skipped: true, reason: 'El compilado semanal dura mas de 90 s; no es un Reel.' }
    : video.scheduled_facebook?.ok
    ? video.scheduled_facebook
    : video.destinationId === 'alofoke'
    ? await publishAlofokeReel(video, facebookPage)
    : await publishFacebookReel({
      pageId: facebookPage?.pageId,
      videoUrl: video.video_url,
      description: video.description,
    });

  let youtube = { skipped: true, reason: 'YouTube solo se publica automaticamente para destino religioso.' };
  // Semana programada: el video ya se subio a YouTube con fecha de estreno al aprobarlo.
  if (video.scheduled_youtube?.ok) {
    youtube = video.scheduled_youtube;
  } else if (video.shouldPublishYouTube) {
    try {
      youtube = await uploadYouTubeVideo({
        fileName: video.fileName,
        title: video.title,
        description: video.description,
        privacyStatus: overrides.privacyStatus || 'public',
        tags: overrides.tags || youtubeTagsFor(video.destinationId).filter((tag) => !video.compilation || tag !== 'Shorts'),
        channelKey: video.youtubeChannelKey || defaultYouTubeChannelKey,
      });
    } catch (error) {
      youtube = {
        ok: false,
        error: error.message,
        code: error.code || 'YOUTUBE_UPLOAD_FAILED',
        reconnect_url: error.reconnect_url || null,
        channelKey: video.youtubeChannelKey || defaultYouTubeChannelKey,
      };
    }
  }

  const attemptedAt = new Date().toISOString();
  if (!publishedOk({ facebook, youtube })) {
    // Ninguna plataforma lo acepto: queda como "fallo la publicacion" para reintentar, no como publicado.
    writeJson(selected.metadataPath, { ...video, last_publish_error: { at: attemptedAt, facebook, youtube } });
    upsertContentItem({
      ...(findContentItem(video.contentId) || {}),
      contentId: video.contentId,
      status: 'publish_failed',
      title: video.title,
      description: video.description,
      last_publish_error: { at: attemptedAt, facebook, youtube },
    });
    appendVideoPublishLog({ mode: 'publish_failed', fileName: video.fileName, destinationId: video.destinationId, contentId: video.contentId, facebook, youtube });
    return {
      ok: false,
      mode: 'publish_failed',
      contentId: video.contentId,
      error: youtube.error || facebook.error || facebook.reason || 'Ninguna plataforma acepto el video.',
      reconnect_url: youtube.reconnect_url || null,
      video,
      facebook,
      youtube,
    };
  }

  const tiktok = video.compilation
    ? { skipped: true, reason: 'El compilado semanal es largo; solo va a YouTube.' }
    : video.scheduled_tiktok?.ok ? video.scheduled_tiktok : await sendGeneratedVideoToTikTok(video);
  const published = {
    mode: 'published',
    fileName: video.fileName,
    destinationId: video.destinationId,
    contentId: video.contentId,
    facebook,
    youtube,
    tiktok,
  };
  appendVideoPublishLog(published);
  appendContentHistory({
    type: 'video_published',
    contentId: video.contentId,
    destinationId: video.destinationId,
    idea: video.idea || video.title,
    ideaIndex: video.ideaIndex,
    title: video.title,
    fileName: video.fileName,
  });
  writeJson(selected.metadataPath, {
    ...video,
    published_at: new Date().toISOString(),
    publish_result: { facebook, youtube, tiktok },
  });
  upsertContentItem({
    ...(findContentItem(video.contentId) || {}),
    contentId: video.contentId,
    status: 'published',
    title: video.title,
    description: video.description,
    published_at: new Date().toISOString(),
    publish_result: { facebook, youtube, tiktok },
    last_publish_error: null,
  });

  // Aporte humano: el comentario fijado lo pega el usuario (la API no permite fijar comentarios).
  if (youtube?.ok && video.pinned_comment) {
    await notifyTelegram([
      `💬 <b>Comentario para fijar</b> en ${escapeHtml(video.title || '')}`,
      youtube.url ? youtube.url : '',
      `<pre>${escapeHtml(video.pinned_comment)}</pre>`,
      'Pégalo como comentario del canal, fíjalo (⋮ → Fijar) y responde a los primeros comentarios del día.',
    ].filter(Boolean).join('\n')).catch(() => {});
  }

  return {
    ok: true,
    mode: 'published',
    video,
    facebook,
    youtube,
    tiktok,
  };
}

function rejectContent(command) {
  const contentId = contentIdFromCommand(command);
  if (!contentId) throw new Error('Usa RECHAZAR seguido del ID exacto del contenido.');
  const item = findContentItem(contentId);
  if (!item) throw new Error(`No existe contenido con ID ${contentId}.`);
  if (item.status === 'published' || item.status === 'scheduled') {
    throw new Error(`El contenido ${contentId} ya fue enviado a una plataforma y no puede rechazarse desde esta cola.`);
  }
  if (item.status === 'rejected') {
    return {
      ok: true,
      mode: 'already_rejected',
      contentId,
      item,
      message: `El contenido ${contentId} ya estaba rechazado. No se regenera ni se reenvia.`,
    };
  }
  const rejectedAt = new Date().toISOString();
  const updated = upsertContentItem({
    ...item,
    status: 'rejected',
    rejected_at: rejectedAt,
    telegram_send_allowed: false,
    delivery_blocked_at: rejectedAt,
  });
  if (item.type === 'video') {
    const generated = generatedVideoForContentId(contentId);
    if (generated) {
      writeJson(generated.metadataPath, {
        ...generated.metadata,
        rejected_at: rejectedAt,
        telegram_send_allowed: false,
        delivery_blocked_at: rejectedAt,
      });
    }
  }
  appendContentHistory({
    type: `${item.type || 'content'}_rejected`,
    contentId,
    destinationId: item.destinationId,
    idea: item.idea,
    contentKey: item.contentKey,
  });
  return {
    ok: true,
    mode: 'rejected',
    contentId,
    item: updated,
    message: `Contenido ${contentId} rechazado. Esta version quedo invalidada y no se publicara ni se reenviara. Si vuelves a generar el tema, se creara una version nueva con otro ID.`,
  };
}

function videoDeliveryStatus(contentIdValue) {
  const contentId = String(contentIdValue || '').trim().toUpperCase();
  const item = findContentItem(contentId);
  const generated = generatedVideoForContentId(contentId);
  if (!item || item.type !== 'video' || !generated) {
    return { ok: false, allowed: false, contentId, reason: 'El preview solicitado no existe.' };
  }
  if (item.status === 'rejected' || isRejectedVideoCandidate(generated)) {
    return { ok: true, allowed: false, contentId, reason: 'La version fue rechazada y su entrega esta bloqueada.' };
  }
  if (item.telegram_sent_at || generated.metadata?.telegram_sent_at) {
    return { ok: true, allowed: false, contentId, reason: 'El preview ya fue entregado y no se reenvia.' };
  }
  return { ok: true, allowed: true, contentId, reason: 'Preview vigente y pendiente de entrega.' };
}

async function buildYouTubeReportFromAccessToken(accessToken, channelKey = defaultYouTubeChannelKey) {
  const key = resolveYouTubeChannelKey(channelKey);
  const channels = await googleGet(
    'https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics&mine=true',
    accessToken,
  );
  const channel = channels.items?.[0];
  if (!channel) {
    throw new Error('No YouTube channel found for the connected account');
  }

  let analytics = null;
  try {
    const params = new URLSearchParams({
      ids: 'channel==MINE',
      startDate: dateDaysAgo(7),
      endDate: dateDaysAgo(1),
      metrics: 'views,likes,comments,subscribersGained',
      dimensions: 'day',
      sort: 'day',
    });
    analytics = await googleGet(`https://youtubeanalytics.googleapis.com/v2/reports?${params}`, accessToken);
  } catch (error) {
    analytics = { error: error.message };
  }

  return {
    connected: true,
    channelKey: key,
    channelLabel: youtubeChannels[key].label,
    generated_at: new Date().toISOString(),
    channel: {
      id: channel.id,
      title: channel.snippet?.title || '',
      description: channel.snippet?.description || '',
      customUrl: channel.snippet?.customUrl || '',
      thumbnails: channel.snippet?.thumbnails || {},
      statistics: {
        viewCount: Number(channel.statistics?.viewCount || 0),
        subscriberCount: channel.statistics?.hiddenSubscriberCount ? null : Number(channel.statistics?.subscriberCount || 0),
        hiddenSubscriberCount: Boolean(channel.statistics?.hiddenSubscriberCount),
        videoCount: Number(channel.statistics?.videoCount || 0),
      },
    },
    analytics_7d: analytics,
  };
}

async function getYouTubeReport(channelKey = defaultYouTubeChannelKey) {
  const key = resolveYouTubeChannelKey(channelKey);
  const reportTokenPath = youtubeTokenPathForChannel(key);
  const token = await refreshAccessToken(readJson(reportTokenPath), reportTokenPath);
  return buildYouTubeReportFromAccessToken(token.access_token, key);
}

function youtubeChannelKeyForId(channelId) {
  return Object.entries(youtubeChannels)
    .find(([, config]) => config.expectedChannelId === channelId)?.[0] || null;
}

async function accessTokenForAnyConnectedYouTubeChannel() {
  for (const key of Object.keys(youtubeChannels)) {
    try {
      const tokenPathForKey = youtubeTokenPathForChannel(key);
      const token = await refreshAccessToken(readJson(tokenPathForKey), tokenPathForKey);
      if (token?.access_token) return token.access_token;
    } catch {}
  }
  throw new Error('No connected YouTube token available for public channel lookup');
}

async function getPublicYouTubeChannelReport(channelKey, originalError = null) {
  const key = resolveYouTubeChannelKey(channelKey);
  const expectedChannelId = youtubeChannels[key].expectedChannelId;
  if (!expectedChannelId) throw originalError || new Error('No expected channel ID configured');
  const accessToken = await accessTokenForAnyConnectedYouTubeChannel();
  const payload = await googleGet(
    `https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics&id=${encodeURIComponent(expectedChannelId)}`,
    accessToken,
  );
  const channel = payload.items?.[0];
  if (!channel) throw originalError || new Error('Expected YouTube channel was not found by ID');
  return {
    connected: false,
    public_metrics: true,
    oauth_required: true,
    channelKey: key,
    channelLabel: youtubeChannels[key].label,
    expectedChannelId,
    error: originalError?.message || null,
    connect_url: `${appBaseUrl}/youtube/start?channel=${key}`,
    generated_at: new Date().toISOString(),
    channel: {
      id: channel.id,
      title: channel.snippet?.title || '',
      description: channel.snippet?.description || '',
      customUrl: channel.snippet?.customUrl || '',
      thumbnails: channel.snippet?.thumbnails || {},
      statistics: {
        viewCount: Number(channel.statistics?.viewCount || 0),
        subscriberCount: channel.statistics?.hiddenSubscriberCount ? null : Number(channel.statistics?.subscriberCount || 0),
        hiddenSubscriberCount: Boolean(channel.statistics?.hiddenSubscriberCount),
        videoCount: Number(channel.statistics?.videoCount || 0),
      },
    },
    analytics_7d: { error: 'OAuth del canal requerido para Analytics 7d' },
  };
}

async function getYouTubeReports() {
  const reports = {};
  for (const key of Object.keys(youtubeChannels)) {
    try {
      reports[key] = await getYouTubeReport(key);
    } catch (error) {
      try {
        reports[key] = await getPublicYouTubeChannelReport(key, error);
      } catch {
        reports[key] = {
          connected: false,
          channelKey: key,
          channelLabel: youtubeChannels[key].label,
          expectedChannelId: youtubeChannels[key].expectedChannelId,
          error: error.message,
          connect_url: `${appBaseUrl}/youtube/start?channel=${key}`,
        };
      }
    }
  }
  return {
    connected: Object.values(reports).some((item) => item.connected),
    generated_at: new Date().toISOString(),
    channels: reports,
    primary: reports[defaultYouTubeChannelKey],
  };
}

function buildReligiousContentPlan() {
  const today = new Date().toISOString().slice(0, 10);
  const themes = [
    {
      title: 'Cuando sientes que Dios esta en silencio',
      hook: 'Si sientes que Dios esta en silencio, este recordatorio es para ti.',
      verse: 'Salmo 46:10',
      angle: 'animo',
    },
    {
      title: 'Una oracion antes de tomar una decision dificil',
      hook: 'Antes de tomar esa decision, ora esto con un corazon sincero.',
      verse: 'Santiago 1:5',
      angle: 'oracion',
    },
    {
      title: 'Lo que David nos ensena sobre volver a empezar',
      hook: 'David cayo, pero no se quedo en el suelo.',
      verse: 'Salmo 51:10',
      angle: 'historia biblica',
    },
    {
      title: 'No confundas la espera con una negativa',
      hook: 'Una espera no siempre es un no; a veces es preparacion.',
      verse: 'Habacuc 2:3',
      angle: 'esperanza',
    },
    {
      title: 'La paz que no depende de las circunstancias',
      hook: 'La paz no es ausencia de problemas; es la presencia de Dios.',
      verse: 'Juan 14:27',
      angle: 'ensenanza',
    },
    {
      title: 'Tres senales de que necesitas pausar y orar',
      hook: 'Si tu mente esta llena y tu corazon esta cansado, pausa aqui.',
      verse: 'Mateo 11:28',
      angle: 'devocional practico',
    },
    {
      title: 'Por que la obediencia pequena tambien importa',
      hook: 'Ese paso pequeno que sigues posponiendo puede ser el que Dios te esta pidiendo.',
      verse: 'Lucas 16:10',
      angle: 'discipulado',
    },
    {
      title: 'Un versiculo para noches de ansiedad',
      hook: 'Guarda esto para la noche en que la ansiedad quiera hablar mas fuerte que tu fe.',
      verse: 'Filipenses 4:6-7',
      angle: 'consuelo',
    },
    {
      title: 'Dios puede trabajar con lo que aun tienes',
      hook: 'No mires solo lo que perdiste; Dios tambien puede multiplicar lo que queda.',
      verse: '2 Reyes 4:2',
      angle: 'reflexion biblica',
    },
    {
      title: 'Perdonar no es debilidad',
      hook: 'Perdonar no justifica la herida; libera tu corazon de cargarla.',
      verse: 'Efesios 4:32',
      angle: 'sanidad',
    },
  ];

  const scripts = themes.slice(0, 3).map((idea, index) => ({
    title: idea.title,
    duration_seconds: 75,
    script: [
      idea.hook,
      `La Biblia nos recuerda en ${idea.verse} que la fe no es solo lo que decimos cuando todo esta facil.`,
      'Hay momentos en que el corazon se cansa, pero esos momentos tambien pueden ser una invitacion a volver a Dios con honestidad.',
      'Hoy toma un minuto en silencio. Respira. Ora sencillo. Pidele a Dios sabiduria, paz y un corazon limpio.',
      'No construyas tu dia solo sobre emociones. Construyelo sobre verdad, obediencia y confianza.',
      'Si esto hablo a tu vida, guardalo y enviaselo a alguien que necesite animo hoy.',
    ].join(' '),
    caption: `${idea.title}. ${idea.verse}. #Fe #Oracion #Dios #Devocional #Cristianos`,
    visual_direction: [
      'Vertical 1080x1920.',
      'Luz natural calida.',
      'Musica instrumental tranquila tipo adoracion.',
      'Subtitulos grandes con una frase por beat.',
      'Usar visuales originales, generados o licenciados.',
    ].join(' '),
    safety_notes: 'Tono devocional respetuoso. Sin promesas falsas de milagros, sin ataques a otras religiones, sin politica.',
    priority: index + 1,
  }));

  return {
    date: today,
    niche: 'religioso',
    language: 'espanol',
    ideas: themes,
    scripts,
    next_actions: [
      'Aprobar un guion para la primera produccion.',
      'Elegir estilo de voz: voz propia, voz IA o solo subtitulos.',
      'Producir un video vertical de 60-90 segundos y publicarlo manualmente primero.',
    ],
  };
}

const weeklyTopicBanks = {
  religioso: [
    'Cuando Dios parece estar en silencio',
    'Una oración corta para empezar el día',
    'No confundas espera con abandono',
    'La paz que no depende de las circunstancias',
    'Un versículo para una noche de ansiedad',
    'Perdonar sin negar la herida',
    'Cómo volver a orar cuando te sientes seco por dentro',
    'La fe cuando tus planes cambian de repente',
    'Un recordatorio para no decidir desde el cansancio',
    'Por qué descansar también puede ser obediencia',
    'La diferencia entre esperar y rendirse',
    'Cuando necesitas paz antes que respuestas',
    'Qué hacer cuando una oración parece no tener respuesta',
    'Aprender a agradecer en un día difícil',
    'La esperanza cuando el diagnóstico asusta',
    'Cómo entregar a Dios una preocupación repetitiva',
    'Una reflexión para quien se siente solo',
    'La paciencia que se construye en lo cotidiano',
    'Cuando necesitas pedir perdón de verdad',
    'Cómo acompañar con fe a alguien que está sufriendo',
    'Una oración antes de tomar una decisión importante',
    'La humildad de reconocer que necesitas ayuda',
    'Cómo cuidar tu corazón sin cerrarte a los demás',
    'El valor de comenzar de nuevo con Dios',
    'Una promesa bíblica para enfrentar el miedo',
    'Cuando comparar tu vida te roba la gratitud',
    'La fe también se demuestra con acciones pequeñas',
    'Cómo mantener esperanza durante una espera larga',
    'Una oración para descansar sin culpa',
    'Qué significa confiar cuando no controlas el resultado',
    'Cómo responder con calma en medio de un conflicto',
    'La importancia de guardar silencio antes de reaccionar',
    'Cuando debes soltar una carga que no te corresponde',
    'Cómo encontrar propósito en una temporada lenta',
    'Una reflexión sobre servir sin buscar reconocimiento',
    'La fortaleza de pedir consejo con humildad',
    'Cómo recuperar la alegría después de una decepción',
    'Una oración por la familia en tiempos de tensión',
    'El valor espiritual de cumplir tu palabra',
    'Cómo reconocer una puerta que conviene dejar cerrada',
    'La compasión como respuesta ante el error ajeno',
    'Una reflexión para terminar el día en paz',
  ],
  esferaclick: [
    'Tres hábitos pequeños que mejoran tu energía durante el día',
    'Una función poco conocida del celular que ahorra tiempo',
    'Curiosidad tecnológica que parecía imposible hace diez años',
    'Un mito común de bienestar que conviene revisar',
    'Una rutina simple para dormir mejor sin comprar nada',
    'Cómo cambia la atención cuando usamos el celular',
    'Una forma sencilla de ordenar tus notificaciones',
    'El truco doméstico mínimo que ahorra tiempo',
    'Por qué recordar menos cosas puede ayudarte a enfocarte',
    'Un error común al cargar el celular durante la noche',
    'Cómo organizar una mañana sin revisar redes al despertar',
    'La regla de dos minutos para evitar tareas acumuladas',
    'Qué ocurre cuando dejas demasiadas pestañas abiertas',
    'Una manera práctica de reducir el ruido digital',
    'Por qué caminar unos minutos puede despejar tus ideas',
    'Cómo preparar un espacio de trabajo con menos distracciones',
    'Una curiosidad sobre la memoria y los olores',
    'El efecto de la luz natural en tu rutina diaria',
    'Cómo usar recordatorios sin convertirlos en ruido',
    'Qué revisar antes de aceptar una prueba gratuita',
    'Una costumbre sencilla para gastar menos agua en casa',
    'Por qué algunas canciones se quedan en la cabeza',
    'Cómo ordenar fotografías sin borrar recuerdos importantes',
    'Una forma fácil de planificar comidas de la semana',
    'Qué significa realmente el modo ahorro de batería',
    'Cómo evitar compras impulsivas desde el celular',
    'Una curiosidad sobre la percepción del tiempo',
    'El beneficio de preparar la ropa la noche anterior',
    'Cómo detectar una suscripción que ya no utilizas',
    'Por qué el cerebro busca completar figuras incompletas',
    'Una forma segura de limpiar la pantalla del teléfono',
    'Cómo crear una lista de pendientes que sí puedas terminar',
    'La diferencia entre descansar y distraerse sin parar',
    'Qué revisar antes de compartir una noticia sorprendente',
    'Cómo aprovechar mejor el calendario del celular',
    'Una curiosidad sobre los colores y la percepción',
    'Por qué conviene dejar espacio libre en el almacenamiento',
    'Cómo reducir interrupciones durante una conversación',
    'Una rutina de cinco minutos para ordenar el escritorio',
    'Qué hacer con los cables que ya no puedes identificar',
    'Cómo elegir una contraseña que puedas administrar',
    'Una curiosidad sobre la forma en que tomamos decisiones',
  ],
  tecnolatino: [
    'Una configuración de privacidad que deberías revisar hoy',
    'Cómo usar IA para ahorrar tiempo en una tarea diaria',
    'Señales simples de una estafa digital',
    'Una función útil para organizar tu día',
    'El ajuste de seguridad que muchos ignoran en WhatsApp',
    'Una forma simple de ordenar archivos en la nube',
    'Cómo revisar permisos de una aplicación',
    'Tres usos prácticos de IA para pequeños negocios',
    'Por qué activar el doble factor sigue siendo importante',
    'Cómo limpiar archivos duplicados sin perder documentos',
    'Qué revisar antes de instalar una extensión del navegador',
    'Cómo reconocer un código QR sospechoso',
    'La diferencia entre copia local y copia en la nube',
    'Cómo proteger una cuenta después de una filtración',
    'Qué permisos no necesita una aplicación de linterna',
    'Cómo compartir archivos grandes sin perder calidad',
    'Una forma segura de prestar tu teléfono desbloqueado',
    'Qué hacer cuando el almacenamiento aparece lleno',
    'Cómo separar cuentas personales y de trabajo',
    'Por qué conviene actualizar el router de casa',
    'Cómo identificar un correo de recuperación falso',
    'Qué revisar antes de comprar almacenamiento digital',
    'Cómo crear respuestas rápidas para tu negocio',
    'Una tarea administrativa que puedes resumir con IA',
    'Cómo eliminar metadatos antes de compartir una fotografía',
    'Qué hacer si recibes un código de acceso que no pediste',
    'Cómo revisar las sesiones abiertas de una cuenta',
    'La utilidad real de un administrador de contraseñas',
    'Cómo evitar perder archivos al cambiar de teléfono',
    'Qué diferencia existe entre archivar y eliminar',
    'Cómo usar el modo concentración de manera práctica',
    'Una señal de que una aplicación consume batería de más',
    'Cómo preparar tu teléfono antes de venderlo',
    'Qué revisar en una red wifi pública',
    'Cómo reducir el rastreo dentro del navegador',
    'Una automatización sencilla para respaldar documentos',
    'Cómo comprobar si un enlace dirige al sitio correcto',
    'Qué significa que una aplicación trabaje en segundo plano',
    'Cómo ordenar tus contactos sin duplicarlos',
    'Una forma responsable de verificar respuestas de IA',
    'Cómo proteger documentos enviados por mensajería',
    'Qué revisar antes de conectar un dispositivo inteligente',
  ],
  gamergadget: [
    'Un ajuste que puede mejorar tu experiencia al jugar',
    'Un accesorio económico que cambia tu setup',
    'Un error común al comprar periféricos gamer',
    'Una curiosidad de hardware para jugadores',
    'Cómo cuidar mejor tus controles y periféricos',
    'Qué revisar antes de comprar un monitor gamer',
    'Cómo ordenar cables sin gastar mucho',
    'La diferencia entre comodidad y apariencia en un setup',
    'Qué mirar antes de comprar audífonos para jugar',
    'Un ajuste de sensibilidad que muchos pasan por alto',
    'Cómo elegir el tamaño correcto de un mouse',
    'Por qué la altura del monitor afecta sesiones largas',
    'Qué significa realmente el tiempo de respuesta',
    'Cómo limpiar un teclado mecánico con seguridad',
    'Cuándo conviene usar cable en vez de wifi',
    'Qué revisar antes de comprar una silla gamer',
    'Cómo evitar que el control desarrolle drift',
    'La diferencia entre tasa de refresco y cuadros por segundo',
    'Cómo reducir ruido sin calentar demasiado la computadora',
    'Qué tipo de iluminación ayuda sin distraer',
    'Cómo comprobar compatibilidad antes de comprar memoria RAM',
    'Qué aporta realmente una alfombrilla grande',
    'Cómo colocar los altavoces en un escritorio pequeño',
    'Cuándo vale la pena cambiar los interruptores del teclado',
    'Cómo elegir un soporte seguro para audífonos',
    'Qué revisar en un control usado antes de comprarlo',
    'Cómo mejorar la ventilación alrededor de la consola',
    'La utilidad de limitar cuadros en algunos juegos',
    'Cómo proteger tus cuentas de videojuegos',
    'Qué hacer antes de actualizar un controlador gráfico',
    'Cómo reducir reflejos en la pantalla',
    'La diferencia entre micrófono USB y uno integrado',
    'Qué revisar antes de comprar un SSD para juegos',
    'Cómo transportar una consola sin dañarla',
    'Por qué la postura importa más que una luz RGB',
    'Cómo organizar cargadores de controles',
    'Qué significa que un teclado tenga anti-ghosting',
    'Cómo probar un monitor para detectar píxeles defectuosos',
    'Cuándo un adaptador barato puede causar problemas',
    'Cómo mantener limpio un mousepad de tela',
    'Qué revisar antes de comprar una capturadora',
    'Cómo configurar una pausa saludable entre partidas',
  ],
  infoboy27: [
    'Un dato curioso que suena falso pero es real',
    'Una historia corta de internet que casi nadie recuerda',
    'Un truco digital simple para compartir con amigos',
    'Una pregunta viral para generar comentarios',
    'Un antes y después de la tecnología cotidiana',
    'Algo que todos usan pero pocos entienden',
    'Una costumbre moderna que cambió sin notarlo',
    'El origen curioso de una palabra común de internet',
    'Un dato de cultura popular que abre debate',
    'Una pregunta simple que divide opiniones',
    'Por qué los teclados conservan el orden QWERTY',
    'El origen del símbolo usado en las direcciones de correo',
    'Cómo nació el gesto de deslizar en una pantalla',
    'Por qué algunas grabaciones antiguas parecen aceleradas',
    'El primer objeto cotidiano vendido por internet',
    'Cómo los mapas digitales calculan una ruta',
    'Por qué reconocemos una melodía con pocas notas',
    'El origen del nombre de una tecnología cotidiana',
    'Cómo cambió la forma de tomar fotografías familiares',
    'Por qué las alarmas utilizan sonidos repetitivos',
    'La historia detrás de un botón que usamos todos los días',
    'Cómo se elegían tonos de llamada antes de los smartphones',
    'Por qué algunos videos parecen más fluidos que otros',
    'El objeto de oficina que inspiró un icono digital',
    'Cómo surgieron los mensajes de voz',
    'Por qué ciertos recuerdos parecen más recientes',
    'El origen de una expresión popular en redes',
    'Cómo cambió la televisión con el control remoto',
    'Por qué miramos el porcentaje de batería tantas veces',
    'La primera función que popularizó las videollamadas',
    'Cómo se enviaban archivos antes de la nube',
    'Por qué los números redondos parecen más atractivos',
    'El origen de los subtítulos en contenidos audiovisuales',
    'Cómo una pequeña vibración comunica información',
    'Por qué algunas aplicaciones usan puntos rojos',
    'La historia de una función tecnológica que desapareció',
    'Cómo cambió la música al dejar de usar discos',
    'Por qué una pantalla refleja mejor ciertos colores',
    'El origen de las listas de reproducción',
    'Cómo nacieron las reacciones rápidas en mensajes',
    'Por qué recordamos mejor una historia que una lista',
    'La evolución de los cargadores de teléfono',
  ],
  // Respaldo si fallan las noticias: obras muy conocidas (dominicanas, mexicanas y turcas), sin vida privada de nadie.
  fanspeliculas: [
    'Por qué Fatmagül sigue enganchando a los fans latinos',
    'El secreto familiar que hizo inolvidable a Kara Sevda',
    'Por qué las novelas turcas conquistaron Latinoamérica',
    'Lo que hizo de Rubí la villana más recordada',
    'Por qué Teresa sigue siendo la ambiciosa favorita',
    'La rivalidad familiar que sostuvo a Hercai',
    'Por qué María la del Barrio sigue siendo un clásico',
    'La venganza que hizo famosa a Ezel',
    'Cuando la suegra es la verdadera villana de la novela',
    'Por qué los finales de novela turca hacen llorar',
    'Las novelas mexicanas que todos vimos en familia',
    'Por qué El Sultán convirtió la historia en telenovela',
    'Lo que las novelas turcas hacen distinto en el romance',
    'Por qué Café con aroma de mujer volvió a enamorar',
    'La pareja imposible que sostuvo a Erkenci Kus',
    'Por qué los villanos de Televisa eran tan odiados',
    'Novelas donde el amor prohibido mueve toda la trama',
    'Por qué Madre fue la novela turca que más lágrimas sacó',
    'La fórmula de la venganza en las novelas mexicanas',
    'Por qué las abuelas siguen viendo novelas de los noventa',
    ],
};

// --- Ideas con IA local: solo para los destinos con video. Se generan con un dia de anticipacion,
// cuando no hay un video en produccion, y quedan fijas para ese dia (GENERAR ... 2 siempre es la misma idea).
const aiIdeaChannels = {
  religioso: {
    count: 6,
    description: 'Vida con Dios: canal cristiano de reflexiones breves (35-50 segundos) para personas que buscan fe, esperanza y paz en su vida diaria. Tono pastoral, cercano y practico; cada video desarrolla una sola idea con apoyo de un pasaje biblico.',
  },
  fanspeliculas: {
    count: 3,
    description: 'Fans Peliculas y Novelas: noticias y comentario de farandula dominicana y de las telenovelas y series del momento (dominicanas, mexicanas y turcas) para fans latinos. Tono entretenido, cercano y respetuoso; siempre basado en noticias reales.',
  },
};
let aiIdeasRunning = false;

async function requestIdeasLocal(prompt) {
  const response = await fetch(`${ollamaBaseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: ollamaScriptModel,
      messages: [
        { role: 'system', content: 'Eres un estratega de contenido para videos cortos en espanol latino. Respondes solo con JSON valido.' },
        { role: 'user', content: prompt },
      ],
      format: { type: 'object', properties: { ideas: { type: 'array', items: { type: 'string' } } }, required: ['ideas'] },
      think: false,
      stream: false,
      keep_alive: 0,
      options: { temperature: 0.9, num_predict: 900, num_ctx: 4096 },
    }),
    signal: AbortSignal.timeout(5 * 60 * 1000),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`Ollama respondio HTTP ${response.status}: ${payload.error || ''}`);
  return JSON.parse(payload.message?.content || '{}').ideas || [];
}

// ----- Crecimiento: rendimiento real de YouTube, noticias de farandula y temas que replican lo que funciono -----
const performancePath = path.join(dataDir, 'performance.json');
const newsCachePath = path.join(dataDir, 'news-cache.json');
const ideaContextPath = path.join(dataDir, 'idea-context.json');
const searxngUrl = (process.env.SEARXNG_URL || 'http://searxng:8080').replace(/\/+$/, '');
const destinationChannelKeys = { religioso: 'vida_con_dios', fanspeliculas: 'fans_peliculas_novelas' };
// Busquedas por tipo: la mayoria de los temas salen de novelas (turcas, mexicanas, dominicanas) y el resto de farandula RD.
const entertainmentQueries = [
  ['novela', 'novela turca'],
  ['novela', 'novela turca capítulo'],
  ['novela', 'Las Estrellas telenovela'],
  ['novela', 'telenovela Televisa'],
  ['novela', 'telenovela mexicana'],
  ['novela', 'Telemundo telenovela'],
  ['novela', 'telenovela dominicana'],
  // 2026-12-13: los exitos fueron capitulos de novelas al aire (Las Estrellas). Busquedas de trama por novela
  // (lista editable en studioSettings.fansNovelas) y de capitulos.
  ['farandula', 'farándula dominicana'],
  ['farandula', 'Alofoke Santiago Matías'],
  ['farandula', 'artistas dominicanos farándula'],
];
// Noticias que no se tocan: tragedias, delitos, salud, cuerpo o vida sexual de personas reales.
const sensitiveNewsPattern = /hacen el amor|sexo|sexual|er[oó]tic|asesin|muer|falleci|arrest|apres|agred|agresi|encarcel|captur|detenid|acusad|c[aá]rcel|prisi[oó]n|\bfbi\b|tiroteo|disparo|accidente|desnud|de m[aá]s frente|vientre|embaraz|hospital|c[aá]ncer|enfermedad|demanda|polic[ií]a|deportad|violencia|abuso|droga|sexual|infidel|golpe/i;
// Solo novelas turcas, mexicanas o dominicanas y farandula de RD (fuera series espanolas, italianas, Hollywood).
const novelaScopePattern = /turc|estambul|mexican|televisa|las ?estrellas|telemundo|univisi|\bvix\b|dominican|yaman|k[iı]van[cç]|tvnotas/i;
const farandulaScopePattern = /dominican|\bRD\b|alofoke|santo domingo|santiago de los caballeros/i;
// La farandula ademas tiene que ser de espectaculo (se colo "Cinco periodistas ingresan a la Academia de Historia").
const farandulaShowPattern = /artista|cantante|actor|actriz|presentador|influencer|youtuber|streamer|reality|\bshow\b|concierto|gira|premio|soberano|farándula|farandula|famos|celebridad|telenovela|novela|serie|pel[ií]cula|merengue|bachata|dembow|urbano|reguet|rapero|alofoke|tiktok|programa de (tv|televisi)|estreno|álbum|album|canci[oó]n|video ?clip|boda|pareja|romance/i;
const dominicanSources = /\.do$|diariolibre|listindiario|remolacha|deultimominuto|elnuevodiario|n digital|cdn\.com\.do|z101|elcaribe/i;
function newsInScope(item) {
  const text = `${item.title} ${item.snippet} ${item.source}`;
  if (sensitiveNewsPattern.test(`${item.title} ${item.snippet}`)) return false;
  if (/\.br$/.test(item.source) || /\b(n[aã]o|tamb[eé]m|dezembro|quarta|pr[oó]ximo cap[ií]tulo da|resumo)\b/i.test(text)) return false;
  if (item.kind === 'novela') return novelaScopePattern.test(text);
  return (farandulaScopePattern.test(text) || dominicanSources.test(item.source)) && farandulaShowPattern.test(`${item.title} ${item.snippet}`);
}

// Los ganadores de antes del cambio a farandula y novelas no se replican (eran otro tipo de video).
const replicaSince = { fanspeliculas: '2026-12-02' };
// 2026-12-12 (pedido del usuario): en Vida con Dios lo que mas rinde es perdon y oracion. Ajustable en studioSettings.ideaFocus.religioso ('' lo apaga).
const ideaFocusDefaults = {
  religioso: 'Enfoque del canal: los videos de PERDON y de ORACION son los que mas vistas tienen. Al menos 5 de cada 7 temas deben ser de perdon (perdonar a otros, a la familia, a la pareja, a uno mismo, pedir perdon, el perdon de Dios) o de oracion (como orar, oraciones para momentos concretos, cuando la oracion no tiene respuesta). Cada uno con una situacion distinta y concreta; los demas, otros temas de fe.',
};
function ideaFocusFor(destinationId) {
  const custom = studioSettings().ideaFocus?.[destinationId];
  return typeof custom === 'string' ? custom.trim() : (ideaFocusDefaults[destinationId] || '');
}

// Nombres propios del texto (palabras en mayuscula que no van al inicio), para que no aparezcan en las imagenes.
function properNamesIn(text) {
  const stop = new Set(['Por', 'Qué', 'Cómo', 'Cuándo', 'Dónde', 'Quién', 'Lo', 'La', 'El', 'Los', 'Las', 'Un', 'Una', 'Si', 'Así', 'Esto', 'Este', 'Esta', 'Netflix', 'Dios']);
  return [...new Set(String(text).split(/\s+/).slice(1)
    .map((word) => word.replace(/[^\p{L}]/gu, ''))
    .filter((word) => word.length > 2 && /^\p{Lu}/u.test(word) && !stop.has(word)))];
}

async function searxngSearch(query, { timeRange = 'week', categories = 'news' } = {}) {
  const params = new URLSearchParams({ q: query, format: 'json', categories, language: 'es', ...(timeRange ? { time_range: timeRange } : {}) });
  const response = await fetch(`${searxngUrl}/search?${params}`, { signal: AbortSignal.timeout(25_000) });
  if (!response.ok) throw new Error(`SearXNG HTTP ${response.status}`);
  const payload = await response.json();
  return (payload.results || []).map((item) => {
    let source = '';
    try { source = new URL(item.url).hostname.replace(/^www\./, ''); } catch {}
    return {
      title: String(item.title || '').replace(/\s+/g, ' ').trim().slice(0, 160),
      snippet: String(item.content || '').replace(/\s+/g, ' ').trim().slice(0, 320),
      url: item.url,
      source,
      date: String(item.publishedDate || '').slice(0, 10) || null,
    };
  }).filter((item) => item.title && item.url && item.snippet.length > 40);
}

// Noticias de la semana para el canal de farandula y novelas (cache de 6 h).
const fansNovelasDefault = ['Tierra de amor y coraje', 'Infinito amor', 'Sabor a ti', 'Mi corazón es tuyo'];
function fansNovelaQueries() {
  const list = studioSettings().fansNovelas;
  // En categoria noticias y con rango de un mes (con "capitulo" o rango de una semana casi no hay resultados).
  return (Array.isArray(list) && list.length ? list : fansNovelasDefault).slice(0, 8).map((name) => ['novela', name, { timeRange: 'month' }]);
}

async function entertainmentNews({ force = false } = {}) {
  const cached = readJson(newsCachePath, null);
  if (!force && cached && Date.now() - Date.parse(cached.fetched_at) < 6 * 3600_000 && cached.items?.length) return cached.items.filter(newsInScope);
  const seen = new Set();
  const items = [];
  for (const [kind, query, options] of [...fansNovelaQueries(), ...entertainmentQueries]) {
    try {
      for (const item of (await searxngSearch(query, options)).slice(0, 6)) {
        const key = normalizeContentKey(item.title).slice(0, 60);
        if (seen.has(item.url) || seen.has(key)) continue;
        if (!newsInScope({ ...item, kind })) continue;
        seen.add(item.url);
        seen.add(key);
        items.push({ ...item, query, kind });
      }
    } catch (error) {
      console.warn(`[noticias] ${query}: ${error.message}`);
    }
  }
  if (items.length) writeJson(newsCachePath, { fetched_at: new Date().toISOString(), items });
  return items.length ? items : (cached?.items || []).filter(newsInScope);
}

function rememberIdeaContext(idea, context) {
  const stored = readJson(ideaContextPath, {});
  stored[normalizeContentKey(idea)] = { ...context, saved_at: new Date().toISOString() };
  const cutoff = Date.now() - 60 * 86_400_000;
  for (const [key, value] of Object.entries(stored)) if (Date.parse(value.saved_at || 0) < cutoff) delete stored[key];
  writeJson(ideaContextPath, stored);
}

// Hechos para el guion: las noticias guardadas al elegir el tema o, si no hay, una busqueda del tema.
async function factsForIdea(idea) {
  const saved = readJson(ideaContextPath, {})[normalizeContentKey(idea)]?.sources || [];
  if (saved.length >= 3) return saved.slice(0, 5);
  // Pocas noticias guardadas: se completan con una busqueda del tema (mas hechos = menos relleno inventado).
  let results = [...saved, ...await searxngSearch(idea, { timeRange: 'month' }).catch(() => [])];
  if (results.length < 2) results = results.concat(await searxngSearch(idea, { timeRange: null, categories: 'general' }).catch(() => []));
  // Contexto de la obra (trama, personajes) para que el guion no repita el mismo dato en todas las escenas.
  const names = properNamesIn(idea).slice(0, 5).join(' ');
  if (names) {
    const background = await searxngSearch(`${names} telenovela trama`, { timeRange: null, categories: 'general' }).catch(() => []);
    results = results.concat(background.slice(0, 4).map((item) => ({ ...item, background: true })));
  }
  const words = significantTopicWords(idea);
  return results
    // Las tramas de ficcion hablan de muertes o venganzas; el filtro de temas delicados es para personas reales.
    .filter((item) => item.background || !sensitiveNewsPattern.test(`${item.title} ${item.snippet}`))
    .filter((item, index, all) => all.findIndex((other) => other.url === item.url) === index)
    .filter((item) => {
      const text = normalizeContentKey(`${item.title} ${item.snippet}`);
      const nameHits = properNamesIn(idea).filter((name) => text.includes(normalizeContentKey(name))).length;
      return nameHits >= 2 || words.filter((word) => text.includes(word.slice(0, Math.max(4, word.length - 2)))).length >= Math.min(2, words.length);
    })
    .slice(0, 6);
}

// Rendimiento real de cada canal en YouTube (cache de 6 h): mejores y peores de las ultimas 2 semanas.
async function channelPerformance(destinationId, { force = false } = {}) {
  const cache = readJson(performancePath, {});
  const cached = cache[destinationId];
  if (!force && cached && Date.now() - Date.parse(cached.updated_at) < 6 * 3600_000) return cached;
  const channelKey = destinationChannelKeys[destinationId];
  const tokenFile = youtubeTokenPathForChannel(channelKey);
  const { access_token: accessToken } = await refreshAccessToken(readJson(tokenFile), tokenFile);
  const channel = (await googleGet('https://www.googleapis.com/youtube/v3/channels?part=statistics,contentDetails&mine=true', accessToken)).items?.[0];
  if (!channel) throw new Error('No se encontro el canal de YouTube.');
  const ids = [];
  let pageToken = '';
  do {
    const page = await googleGet(`https://www.googleapis.com/youtube/v3/playlistItems?part=contentDetails&maxResults=50&playlistId=${channel.contentDetails.relatedPlaylists.uploads}${pageToken ? `&pageToken=${pageToken}` : ''}`, accessToken);
    ids.push(...(page.items || []).map((item) => item.contentDetails.videoId));
    pageToken = page.nextPageToken;
  } while (pageToken && ids.length < 300);
  const videos = [];
  for (let index = 0; index < ids.length; index += 50) {
    const batch = await googleGet(`https://www.googleapis.com/youtube/v3/videos?part=snippet,statistics,status&id=${ids.slice(index, index + 50).join(',')}`, accessToken);
    for (const video of batch.items || []) {
      if (video.status?.privacyStatus !== 'public') continue;
      videos.push({
        id: video.id,
        title: video.snippet?.title || '',
        published: video.snippet?.publishedAt,
        views: Number(video.statistics?.viewCount || 0),
        likes: Number(video.statistics?.likeCount || 0),
        comments: Number(video.statistics?.commentCount || 0),
      });
    }
  }
  // Ventana: publicados hace 36 h a 14 dias (los mas nuevos aun no tienen vistas suficientes).
  const now = Date.now();
  let recent = videos.filter((video) => now - Date.parse(video.published) >= 36 * 3600_000 && now - Date.parse(video.published) <= 14 * 86_400_000);
  if (recent.length < 6) recent = videos.filter((video) => now - Date.parse(video.published) >= 36 * 3600_000 && now - Date.parse(video.published) <= 30 * 86_400_000);
  const retention = {};
  if (recent.length) {
    try {
      const params = new URLSearchParams({
        ids: 'channel==MINE',
        startDate: dateDaysAgo(30),
        endDate: dateDaysAgo(0),
        metrics: 'views,averageViewPercentage,subscribersGained',
        dimensions: 'video',
        filters: `video==${recent.map((video) => video.id).join(',')}`,
        maxResults: '200',
        sort: '-views',
      });
      for (const row of (await googleGet(`https://youtubeanalytics.googleapis.com/v2/reports?${params}`, accessToken)).rows || []) {
        retention[row[0]] = { viewPercentage: Math.round(row[2]), subscribersGained: row[3] };
      }
    } catch (error) {
      console.warn(`[rendimiento] ${destinationId}: sin retencion (${error.message})`);
    }
  }
  const ranked = recent
    .map((video) => ({ ...video, ...(retention[video.id] || {}) }))
    .sort((a, b) => b.views - a.views);
  let weekly = null;
  try {
    const params = new URLSearchParams({ ids: 'channel==MINE', startDate: dateDaysAgo(7), endDate: dateDaysAgo(1), metrics: 'views,subscribersGained,subscribersLost' });
    const row = (await googleGet(`https://youtubeanalytics.googleapis.com/v2/reports?${params}`, accessToken)).rows?.[0];
    if (row) weekly = { views: row[0], subscribersGained: row[1], subscribersLost: row[2] };
  } catch {}
  const result = {
    updated_at: new Date().toISOString(),
    destinationId,
    subscribers: Number(channel.statistics?.subscriberCount || 0),
    totalViews: Number(channel.statistics?.viewCount || 0),
    weekly,
    window: ranked.length,
    medianViews: ranked.length ? ranked.map((video) => video.views).sort((a, b) => a - b)[Math.floor(ranked.length / 2)] : 0,
    top: ranked.slice(0, 5),
    bottom: ranked.slice(-4).reverse(),
    allTimeTop: [...videos].sort((a, b) => b.views - a.views).slice(0, 5),
  };
  writeJson(performancePath, { ...readJson(performancePath, {}), [destinationId]: result });
  return result;
}

// Titulos: sin relleno ("hoy", "diaria"), sin cortes y con largo de titulo de Short.
function titleProblem(title) {
  const words = title.split(/\s+/);
  const last = normalizeContentKey(words[words.length - 1] || '');
  if (title.length < 18 || title.length > 80) return 'largo';
  if (/\b(hoy( mismo)?|diaria|diario|ahora mismo)$/i.test(title)) return 'relleno al final';
  if (['de', 'la', 'el', 'en', 'y', 'que', 'a', 'con', 'por', 'para', 'los', 'las', 'del', 'un', 'una', 'su', 'tu', 'al', 'o'].includes(last)) return 'cortado';
  if (/^(descubre|titulo|tema)\b/i.test(title)) return 'formula';
  return null;
}

function cleanIdeaTitle(raw) {
  return polishSpanishText(String(raw || '').replace(/^[\s\-*\d.)]+/, '').replace(/^(t[ií]tulo|tema)\s*:\s*/i, '').replace(/["“”#*]/g, '').replace(/\s+/g, ' ').trim())
    .replace(/[.]+$/, '')
    .replace(/^Por que\b/, 'Por qué').replace(/^Como\b/, 'Cómo').replace(/^Que\b/, 'Qué').replace(/^Cual(es)?\b/, (word) => word.replace('Cual', 'Cuál'));
}

// Segunda pasada (IA local, gratis): corrige la redaccion de cada titulo o lo descarta (null) si no tiene arreglo.
async function reviewTitlesLocal(titles) {
  if (!titles.length) return titles;
  const response = await fetch(`${ollamaBaseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: ollamaScriptModel,
      messages: [{
        role: 'user',
        content: [
          'Eres corrector de estilo de titulos de YouTube en espanol latino. Para cada titulo devuelve la version corregida:',
          'gramatica y concordancia correctas, tildes, natural como lo diria una persona, entre 5 y 11 palabras, sin cambiar el sentido ni los nombres propios ni agregar datos.',
          'Si el titulo es correcto, devuelvelo igual. Si no tiene sentido, devuelve una cadena vacia.',
          ...titles.map((title, index) => `${index + 1}. ${title}`),
        ].join('\n'),
      }],
      format: { type: 'object', properties: { titles: { type: 'array', items: { type: 'string' } } }, required: ['titles'] },
      think: false,
      stream: false,
      keep_alive: 0,
      options: { temperature: 0.2, num_predict: 1500, num_ctx: 4096 },
    }),
    signal: AbortSignal.timeout(4 * 60 * 1000),
  });
  const payload = await response.json().catch(() => ({}));
  const fixed = JSON.parse(payload.message?.content || '{}').titles || [];
  if (fixed.length !== titles.length) throw new Error('la revision no devolvio todos los titulos');
  // El corrector no puede volver afirmacion lo que la noticia dice como posibilidad o pregunta.
  const hedge = /podr[ií]a|habr[ií]a|ser[ií]a|\?|rumor|posible|quiz[aá]s|tal vez/i;
  return fixed.map((title, index) => {
    if (!String(title || '').trim()) return null;
    const clean = cleanIdeaTitle(title);
    if (hedge.test(titles[index]) && !hedge.test(clean)) return titles[index];
    const before = significantTopicWords(titles[index]);
    const kept = before.filter((word) => normalizeContentKey(clean).includes(word.slice(0, Math.max(4, word.length - 2)))).length;
    return before.length && kept / before.length < 0.6 ? titles[index] : clean;
  });
}

async function requestStructuredIdeasLocal(prompt) {
  const response = await fetch(`${ollamaBaseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: ollamaScriptModel,
      messages: [
        { role: 'system', content: 'Eres un estratega de contenido para videos cortos en espanol latino. Respondes solo con JSON valido.' },
        { role: 'user', content: prompt },
      ],
      format: {
        type: 'object',
        properties: {
          ideas: {
            type: 'array',
            items: {
              type: 'object',
              properties: { title: { type: 'string' }, kind: { type: 'string', enum: ['replica', 'nueva'] }, based_on: { type: 'integer' }, news: { type: 'array', items: { type: 'integer' } }, novela: { type: 'string' } },
              required: ['title', 'kind', 'based_on', 'news'],
            },
          },
        },
        required: ['ideas'],
      },
      think: false,
      stream: false,
      keep_alive: 0,
      options: { temperature: 0.85, num_predict: 2200, num_ctx: 8192 },
    }),
    signal: AbortSignal.timeout(6 * 60 * 1000),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`Ollama respondio HTTP ${response.status}: ${payload.error || ''}`);
  return JSON.parse(payload.message?.content || '{}').ideas || [];
}

// Elige los temas: la mitad replica (con titulo y angulo nuevos) lo que mejor funciono en las
// ultimas 2 semanas; la otra mitad son temas nuevos (en farandula, sacados de noticias reales de la semana).
// Fans (revision 2026-12-13): los exitos fueron momentos fuertes de la trama con el nombre de la novela en el titulo
// (el 20 % de las vistas viene de busquedas); los fracasos, noticias de actores, escenas tranquilas y la misma pareja repetida.
const fansWeakMoment = /\b(conversa|conversan|platica|platican|charla|charlan|cocina|cocinan|se desahoga|desahoga|pasea|pasean|disfruta|disfrutan|celebra su|posa|posan|protagoniza|protagonizan|conoce a los actores)\b/i;
// Noticias de produccion o de actores (estrenos, papeles, plataformas): 3-105 vistas.
const fansProductionNews = /\b(papel|rol|reparto|elenco|actor|actriz|actores|estreno|estrena|estrenan|temporada|adaptaci[oó]n|versi[oó]n|grabaci[oó]n|rodaje|hbo|netflix|disney|vix|plataforma|pantalla|llega con|regresa con|nueva historia|nueva serie|nueva novela|personajes de|qui[eé]n es qui[eé]n|premio|festival|ser[aá] la villana|villana de|adapta|televisi[oó]n abierta|por qu[eé] .* (enganch|conquist))\b/i;
const fansNameStop = new Set(['Por', 'Qué', 'Cómo', 'Cuándo', 'Dónde', 'Quién', 'Lo', 'La', 'El', 'Los', 'Las', 'Un', 'Una', 'Si', 'Así', 'En', 'Y', 'Tras', 'Al', 'Del']);
function fansCharacters(title, novela = '') {
  const novelaWords = new Set(String(novela).split(/\s+/).map((word) => normalizeContentKey(word)));
  return [...new Set(String(title).split(/\s+/).map((word) => word.replace(/[^\p{L}]/gu, ''))
    .filter((word) => word.length > 2 && /^\p{Lu}/u.test(word) && !fansNameStop.has(word) && !novelaWords.has(normalizeContentKey(word))))];
}
function fansIdeaCheck(rawIdea, rawNovela, accepted, recentTitles, sources = []) {
  const idea = String(rawIdea || '').replace(/^(r[eé]plica|nueva|tema)\s*[:\-]\s*/i, '').trim();
  const novela = String(rawNovela || '').replace(/["“”«»]/g, '').replace(/^(la |el )?(novela|telenovela|serie)\s+/i, '').trim();
  if (!novela || novela.split(/\s+/).length > 6) return { ok: false, reason: 'sin nombre de novela' };
  if (fansWeakMoment.test(idea)) return { ok: false, reason: 'momento flojo' };
  if (fansProductionNews.test(idea)) return { ok: false, reason: 'noticia de produccion o de actores' };
  // Tiene que salir de una noticia real que nombre la novela (las replicas sin noticia inventaban la trama).
  const sourceText = normalizeContentKey(sources.map((source) => `${source.title} ${source.snippet} ${source.url}`).join(' ')).replace(/-/g, ' ');
  if (!sources.length) return { ok: false, reason: 'sin noticia' };
  if (!sourceText.includes(normalizeContentKey(novela))) return { ok: false, reason: `la noticia no nombra "${novela}"` };
  let title = idea;
  if (!normalizeContentKey(title).includes(normalizeContentKey(novela))) {
    title = `${title.replace(/[.!]+$/, '')} en ${novela}`;
    if (title.length > 80) return { ok: false, reason: 'sin nombre de novela y no cabe' };
  }
  const key = normalizeContentKey(novela);
  // Maximo 2 por novela entre la tanda y lo de +-7 dias (los titulos viejos sin nombre de novela no cuentan).
  const sameNovela = [...accepted.map((item) => item.idea), ...recentTitles].filter((other) => normalizeContentKey(other).includes(key)).length;
  if (sameNovela >= 2) return { ok: false, reason: `ya hay 2 de ${novela}` };
  // La misma pareja (2+ personajes en comun) no se repite en la tanda ni con lo de esta semana.
  const characters = fansCharacters(title, novela);
  const repeated = [...accepted.map((item) => item.idea), ...recentTitles].find((other) => fansCharacters(other, novela).filter((name) => characters.includes(name)).length >= 2);
  if (repeated) return { ok: false, reason: `mismos personajes que "${repeated}"` };
  return { ok: true, idea: title, novela };
}

async function generateAiIdeas(destinationId, dateKey, { count: requested } = {}) {
  const { count: defaultCount, description } = aiIdeaChannels[destinationId];
  const count = requested || defaultCount;
  const bank = weeklyTopicBanks[destinationId];
  const stored = readJson(aiIdeasPath, {});
  const since = Date.parse(dateKey) - 30 * 86_400_000;
  const recentTitles = readContentHistory()
    .filter((item) => item.destinationId === destinationId && Date.parse(item.created_at || item.generated_at || '') >= since)
    .map((item) => item.idea || item.title)
    .concat(Object.entries(stored).filter(([day]) => day !== dateKey && Date.parse(day) >= since).flatMap(([, day]) => day[destinationId] || []));
  const avoid = new Set(recentTitles.map(normalizeContentKey));
  const seenWords = [...recentTitles, ...bank].map(significantTopicWords).filter((words) => words.length);
  const overlap = (idea, list) => {
    const words = significantTopicWords(idea);
    return list.reduce((best, other) => {
      const shared = words.filter((word) => other.includes(word)).length;
      return Math.max(best, shared / Math.max(1, Math.min(words.length, other.length)));
    }, 0);
  };

  let performance = null;
  try {
    performance = await channelPerformance(destinationId);
  } catch (error) {
    console.warn(`[ideas] ${destinationId}: sin datos de rendimiento (${error.message})`);
  }
  const winners = (performance?.top || [])
    .filter((video) => video.views >= Math.max(20, (performance.medianViews || 0) * 1.3))
    .filter((video) => !replicaSince[destinationId] || String(video.published).slice(0, 10) >= replicaSince[destinationId])
    .slice(0, 4);
  const losers = (performance?.bottom || []).slice(0, 4);
  const news = destinationId === 'fanspeliculas' ? (await entertainmentNews().catch(() => [])).slice(0, 30) : [];
  const replicaCount = winners.length ? Math.ceil(count / 2) : 0;

  const prompt = [
    `Canal: ${description}`,
    `Propon ${count + 5} temas para los proximos videos. Cada tema es el TITULO publico del video: entre 5 y 11 palabras, concreto, que nombre una situacion, emocion o historia especifica.`,
    winners.length ? `Videos que MEJOR funcionaron en las ultimas 2 semanas (numerados):\n${winners.map((video, index) => `${index + 1}. "${video.title}" (${video.views} vistas${video.viewPercentage ? `, ${video.viewPercentage}% visto` : ''})`).join('\n')}` : '',
    replicaCount ? `${replicaCount} de los temas deben ser "replica": el MISMO tema o dolor de uno de esos videos ganadores, con un titulo totalmente distinto y un angulo nuevo (otra situacion, otra pregunta, otro momento). En "based_on" pon el numero del ganador.${destinationId === 'fanspeliculas' ? ' En novelas, la replica es la MISMA novela pero OTRO hecho o capitulo que este en las noticias de abajo (pon sus numeros en "news"), nunca el mismo suceso contado otra vez ni un hecho inventado.' : ''}` : '',
    destinationId === 'religioso' && ideaFocusFor(destinationId) ? ideaFocusFor(destinationId) : '',
    destinationId === 'fanspeliculas'
      ? [
        'Enfoque del canal: SOLO lo que pasa DENTRO de las telenovelas del momento (turcas, mexicanas y dominicanas). Nada de farandula ni de noticias sobre actores (estrenos de series, vacaciones, premios, entrevistas): esos videos tuvieron 3-105 vistas y los de la trama 240-513.',
        'Cada tema es un MOMENTO FUERTE de un capitulo: se revela un secreto, una traicion, un enfrentamiento, una exigencia, un beso, una boda, un regreso, una venganza, una despedida o un final. Descarta escenas tranquilas (conversan, cocinan, se desahoga, pasean).',
        'El TITULO debe terminar con "en <nombre de la novela>" (por ejemplo "Jerónimo exige su parte del rancho en Tierra de Amor"): la gente busca la novela por su nombre. En "novela" pon ese nombre exacto, tal como sale en la noticia.',
        'Como mucho 2 temas de la misma novela, y nunca dos temas con los mismos personajes.',
      ].join(' ')
      : '',
    news.length ? `Noticias reales de esta semana (numeradas). Los temas "nueva" de este canal DEBEN salir de estas noticias; en "news" pon los numeros de las noticias que usa (1 a 3):\n${news.map((item, index) => `${index + 1}. [${item.kind === 'novela' ? 'NOVELA' : 'FARANDULA'}] ${item.title} — ${item.snippet.slice(0, 160)} (${item.source})`).join('\n')}` : '',
    news.length ? 'Elige las noticias con mas interes para fans latinos (capitulos que dan de que hablar, estrenos, finales, rating, regresos, realities). Cada tema trata UNA sola noticia y su titulo es FIEL a ella: no mezcles ganchos de otros videos con personas reales, no insinues romances, peleas ni escandalos que la noticia no afirma, y nada sobre el cuerpo, la salud o la vida sexual de nadie.' : '',
    `Los demas temas son "nueva" (based_on = 0).`,
    losers.length ? `Estos funcionaron MAL; evita su estilo de titulo:\n- ${losers.map((video) => `"${video.title}" (${video.views} vistas)`).join('\n- ')}` : '',
    'Estilo de titulo que funciona: nombra el dolor o la situacion concreta ("Cuando Dios parece estar en silencio", "La esperanza cuando el diagnóstico asusta"). NO termines con "hoy", "hoy mismo" ni "diaria"; no empieces con "Descubre"; sin dos puntos, numeracion, comillas, emojis ni hashtags.',
    'Escribe con ortografia perfecta y todas las tildes (Por qué, Cómo, Qué, música, película).',
    recentTitles.length ? `Titulos ya usados en los ultimos 30 dias (no los repitas tal cual):\n- ${[...new Set(recentTitles)].slice(-40).join('\n- ')}` : '',
  ].filter(Boolean).join('\n\n');

  // Fans: titulos de los ultimos 7 dias y de la semana planeada (para no repetir la misma pareja).
  const fansRecentWeek = destinationId === 'fanspeliculas' ? [
    ...readContentHistory().filter((item) => item.destinationId === destinationId && Date.parse(item.created_at || item.generated_at || '') >= Date.parse(dateKey) - 7 * 86_400_000).map((item) => item.title || item.idea),
    ...(readWeekPlan()?.items || []).filter((item) => item.destinationId === destinationId && item.idea && Math.abs(Date.parse(item.date) - Date.parse(dateKey)) <= 7 * 86_400_000).map((item) => item.idea),
  ].filter(Boolean) : [];
  const accepted = [];
  for (let round = 1; round <= 2 && accepted.length < count; round += 1) {
  const rawIdeas = await requestStructuredIdeasLocal(prompt);
  const reviewed = await reviewTitlesLocal(rawIdeas.map((raw) => cleanIdeaTitle(raw?.title))).catch(() => null);
  const debug = (idea, reason) => { if (process.env.IDEAS_DEBUG) console.log(`[ideas-debug] ${reason}: ${idea}`); };
  if (process.env.IDEAS_DEBUG) console.log(`[ideas-debug] crudas ${rawIdeas.length}, revisadas ${reviewed ? 'si' : 'no'}`, JSON.stringify(rawIdeas).slice(0, 1500));
  for (const [rawIndex, raw] of rawIdeas.entries()) {
    const idea = reviewed ? reviewed[rawIndex] : cleanIdeaTitle(raw?.title);
    debug(idea, `candidata (${raw?.kind}, news ${JSON.stringify(raw?.news)})`);
    if (sensitiveNewsPattern.test(idea || '')) continue;
    const key = normalizeContentKey(idea);
    if (!idea || titleProblem(idea) || avoid.has(key) || accepted.some((item) => normalizeContentKey(item.idea) === key)) { debug(idea, `descartada titulo/repetida (${idea ? titleProblem(idea) : 'vacia'})`); continue; }
    try { assertAllowedText(idea); } catch { continue; }
    const winner = raw.kind === 'replica' ? winners[Number(raw.based_on) - 1] : null;
    // Una replica puede compartir tema con su ganador, pero no ser casi el mismo titulo.
    // En novelas la replica debe contar OTRO momento de la misma novela, no el mismo hecho ("Jeronimo pide/exige su parte del rancho").
    const replicaLimit = destinationId === 'fanspeliculas' ? 0.5 : 0.75;
    if (winner ? overlap(idea, [significantTopicWords(winner.title)]) >= replicaLimit : overlap(idea, seenWords) >= 0.6) continue;
    // Ni casi iguales entre si ("Cuida tu cuerpo..." y "Cuidando tu cuerpo..." salieron en dias seguidos),
    // ni dos replicas del mismo ganador, ni parecidos a titulos de los ultimos 30 dias.
    if (overlap(idea, accepted.map((item) => significantTopicWords(item.idea))) >= 0.5) { debug(idea, 'descartada parecida a otra de la tanda'); continue; }
    if (winner && accepted.some((item) => item.basedOn?.id === winner.id)) { debug(idea, 'descartada segunda replica del mismo ganador'); continue; }
    // (Las nuevas ya se comparan con seenWords; una replica si puede parecerse a SU ganador, pero no a otros recientes.)
    if (winner && overlap(idea, recentTitles.filter((title) => normalizeContentKey(title) !== normalizeContentKey(winner.title)).map(significantTopicWords).filter((words) => words.length)) >= 0.75) { debug(idea, 'descartada replica parecida a otro titulo reciente'); continue; }
    const sources = (Array.isArray(raw.news) ? raw.news : []).map((number) => news[Number(number) - 1]).filter(Boolean).slice(0, 3);
    if (destinationId === 'fanspeliculas' && !winner && news.length && !sources.length) { debug(idea, 'descartada sin noticia'); continue; }
    let finalIdea = idea;
    if (destinationId === 'fanspeliculas') {
      const checked = fansIdeaCheck(idea, raw.novela, accepted, fansRecentWeek, sources);
      if (!checked.ok) { debug(idea, `descartada fans (${checked.reason})`); continue; }
      finalIdea = checked.idea;
    }
    accepted.push({ idea: finalIdea, kind: winner ? 'replica' : 'nueva', basedOn: winner ? { id: winner.id, title: winner.title, views: winner.views } : null, sources });
  }
  }
  // Primero las replicas que pide la proporcion, luego las nuevas.
  const replicas = accepted.filter((item) => item.kind === 'replica').slice(0, replicaCount);
  let fresh = accepted.filter((item) => item.kind !== 'replica');
  if (destinationId === 'fanspeliculas') {
    // Auditoria 2026-12-07: las novelas tuvieron 190-510 vistas y la farandula 7-67.
    // Casi todo novelas: como mucho 1 de farandula cada 7, y solo si faltan novelas para llenar.
    const novelas = fresh.filter((item) => item.sources.some((source) => source.kind === 'novela'));
    // 2026-12-13: la farandula y las noticias de actores ya no entran (3-105 vistas contra 240-513 de la trama).
    const farandula = [];
    fresh = [];
    while (novelas.length || farandula.length) {
      for (let k = 0; k < 6 && novelas.length; k += 1) fresh.push(novelas.shift());
      if (farandula.length) fresh.push(farandula.shift());
    }
  }
  const chosen = [];
  for (let index = 0; chosen.length < count && (index < replicas.length || index < fresh.length); index += 1) {
    if (replicas[index]) chosen.push(replicas[index]);
    if (fresh[index] && chosen.length < count) chosen.push(fresh[index]);
  }
  for (const item of chosen) rememberIdeaContext(item.idea, { destinationId, kind: item.kind, basedOn: item.basedOn, sources: item.sources.map(({ title, snippet, url, source, date, kind }) => ({ title, snippet, url, source, date, kind })) });
  const ideas = chosen.map((item) => item.idea);
  console.log(`[ideas] ${destinationId}: ${replicas.length} replicas de ganadores, ${fresh.length} nuevas${news.length ? ` (${news.length} noticias)` : ''}`);
  // Si el modelo dio pocas ideas validas, se completa con las listas fijas que no se usaron hace poco.
  for (const item of bank) {
    // Fans: los temas genericos de la lista fija tuvieron 10-60 vistas; mejor menos ideas que relleno.
    if (destinationId === 'fanspeliculas') break;
    if (ideas.length >= count) break;
    if (!avoid.has(normalizeContentKey(item)) && !ideas.includes(item)) ideas.push(item);
  }
  return ideas.slice(0, count);
}

async function refreshAiIdeas() {
  if (ideasProvider !== 'local' || aiIdeasRunning || activeVideoJob) return;
  aiIdeasRunning = true;
  try {
    const today = Math.floor(Date.now() / 86_400_000) * 86_400_000;
    // Solo manana: las de hoy ya se anunciaron en el plan de la manana y no deben cambiar a mitad del dia.
    for (const dateKey of [new Date(today + 86_400_000).toISOString().slice(0, 10)]) {
      for (const destinationId of Object.keys(aiIdeaChannels)) {
        if (activeVideoJob) return;
        if (readJson(aiIdeasPath, {})[dateKey]?.[destinationId]) continue;
        try {
          const ideas = await generateAiIdeas(destinationId, dateKey);
          const stored = readJson(aiIdeasPath, {});
          stored[dateKey] = { ...(stored[dateKey] || {}), [destinationId]: ideas };
          const cutoff = new Date(today - 30 * 86_400_000).toISOString().slice(0, 10);
          for (const day of Object.keys(stored)) if (day < cutoff) delete stored[day];
          writeJson(aiIdeasPath, stored);
          console.log(`[ideas] ${dateKey} ${destinationId}: ${ideas.join(' | ')}`);
        } catch (error) {
          console.warn(`[ideas] ${dateKey} ${destinationId}: fallo la IA local (${error.message}); se reintenta luego`);
        }
      }
    }
  } finally {
    aiIdeasRunning = false;
  }
}

function buildMultiplatformPlan(referenceDate = new Date()) {
  const planDate = new Date(referenceDate);
  if (!Number.isFinite(planDate.getTime())) throw new Error('Fecha de plan invalida.');
  const today = planDate.toISOString().slice(0, 10);
  const destinations = [
    {
      id: 'religioso',
      destination: 'Vida con Dios',
      platforms: ['Facebook imagen+caption', 'Facebook Reels', 'YouTube Shorts', 'TikTok manual MP4'],
      niche: 'religioso',
      ideas: pickDailyIdeas('religioso', weeklyTopicBanks.religioso, 6, planDate),
      format: 'Facebook: imagen + caption o Reel. Video 35-50s para Facebook Reels, YouTube Shorts y TikTok manual de Vida con Dios.',
      caption: 'Un recordatorio breve para volver a la fe con calma. #Fe #Dios #Oracion #Devocional #Cristianos',
      growth_goal: 'Construir una audiencia constante con contenido original y útil.',
      youtubeChannelKey: 'vida_con_dios',
    },
    {
      id: 'esferaclick',
      destination: 'EsferaClick.com',
      platforms: ['Facebook imagen+caption', 'Facebook Reels'],
      niche: 'curiosidades, tecnologia, salud general, estilo de vida',
      ideas: pickDailyIdeas('esferaclick', weeklyTopicBanks.esferaclick, 6, planDate),
      format: 'Facebook: imagen original + caption o Reel. Sin TikTok configurado para esta pagina.',
      caption: 'Dato rapido para aprender algo util hoy. #EsferaClick #Curiosidades #Tecnologia #EstiloDeVida #Reels',
      growth_goal: 'Validar temas con alto alcance antes de aumentar el volumen.',
    },
    {
      id: 'tecnolatino',
      destination: 'Tecno-Latino',
      platforms: ['Facebook imagen+caption', 'Facebook Reels'],
      niche: 'tecnologia, apps, IA, seguridad simple',
      ideas: pickDailyIdeas('tecnolatino', weeklyTopicBanks.tecnolatino, 6, planDate),
      format: 'Facebook: imagen original + caption o Reel con pasos claros. Sin TikTok configurado para esta pagina.',
      caption: 'Tecnologia simple para usar mejor tus herramientas. #Tecnologia #IA #Apps #SeguridadDigital',
      growth_goal: 'Mejorar frecuencia e interacción de forma sostenible.',
    },
    {
      id: 'gamergadget',
      destination: 'Gamer Gadget RD',
      platforms: ['Facebook imagen+caption', 'Facebook Reels'],
      niche: 'gaming, accesorios, setups',
      ideas: pickDailyIdeas('gamergadget', weeklyTopicBanks.gamergadget, 6, planDate),
      format: 'Facebook: imagen original + caption o Reel con comparacion/consejo practico. Sin TikTok configurado para esta pagina.',
      caption: 'Tip gamer rapido para mejorar tu setup. #Gaming #Setup #Gadgets #GamerRD',
      growth_goal: 'Medir alcance a partir de consejos prácticos.',
    },
    {
      id: 'infoboy27',
      destination: 'Infoboy27',
      platforms: ['Facebook imagen+caption', 'Facebook Reels'],
      niche: 'viral general y tecnologia ligera',
      ideas: pickDailyIdeas('infoboy27', weeklyTopicBanks.infoboy27, 6, planDate),
      format: 'Facebook: imagen original + caption o Reel de alto gancho con pregunta final. Sin TikTok configurado para esta pagina.',
      caption: 'Dato rapido para comentar y compartir. #Curiosidades #Viral #Tecnologia #Info',
      growth_goal: 'Aumentar interacciones y señales de distribución.',
    },
    {
      id: 'fanspeliculas',
      destination: 'Fans Peliculas y Novelas',
      platforms: ['YouTube Shorts'],
      niche: 'farandula dominicana y telenovelas dominicanas, mexicanas y turcas',
      ideas: pickDailyIdeas('fanspeliculas', weeklyTopicBanks.fanspeliculas, 3, planDate),
      format: 'Video vertical 40-58 segundos de farandula y novelas (dominicanas, mexicanas y turcas), basado en noticias reales con opinion propia.',
      caption: 'Farándula y novelas del momento. #Farandula #Novelas #NovelasTurcas #Telenovelas #Shorts',
      growth_goal: 'Medir la retención y respuesta de la audiencia por tema.',
      youtubeChannelKey: 'fans_peliculas_novelas',
    },
  ].filter((destination) => Boolean(destination.youtubeChannelKey));

  for (const destination of destinations) {
    destination.postIdeas = [];
    destination.videoIdeas = destination.ideas.slice(0, 3);
    assertAllowedText(
      destination.destination,
      destination.postIdeas,
      destination.videoIdeas,
      destination.caption,
      destination.growth_goal,
    );
  }

  return {
    date: today,
    language: 'espanol',
    strategy: 'Facebook esta deshabilitado temporalmente. El plan genera solamente videos para YouTube y MP4 para TikTok manual.',
    destinations,
    tiktok_status: 'Solo Vida con Dios tiene TikTok manual; no generar TikTok para las otras paginas.',
    youtube_status: 'YouTube automatico usa canal por destino: Vida con Dios y Fans Peliculas y Novelas.',
    facebook_status: 'Deshabilitado temporalmente: no se generan posts ni se publican Reels.',
  };
}

async function buildReadinessReport() {
  const plan = buildMultiplatformPlan();
  const channels = [];
  for (const [key, config] of Object.entries(youtubeChannels)) {
    try {
      const report = await getYouTubeReport(key);
      channels.push({
        key,
        label: config.label,
        connected: report.channel?.id === config.expectedChannelId,
        channelId: report.channel?.id || null,
        title: report.channel?.title || null,
      });
    } catch (error) {
      channels.push({
        key,
        label: config.label,
        connected: false,
        channelId: null,
        error: error.message,
      });
    }
  }
  const facebook = plan.destinations.filter((destination) => destination.postIdeas.length);
  const posts = facebook.reduce((total, destination) => total + destination.postIdeas.length, 0);
  const reels = facebook.reduce((total, destination) => total + destination.videoIdeas.length, 0);
  const youtubeVideos = plan.destinations
    .filter((destination) => destination.youtubeChannelKey)
    .reduce((total, destination) => total + destination.videoIdeas.length, 0);
  const serviceStatus = readJson(serviceStatusPath, {});
  const provider = serviceStatus.media_provider || { status: openaiApiKey ? 'configured' : 'missing' };
  const lines = [
    `Reporte de preparacion - ${plan.date}`,
    '',
    `YouTube: ${channels.filter((channel) => channel.connected).length}/${channels.length} canales conectados`,
    ...channels.map((channel) => `- ${channel.label}: ${channel.connected ? `conectado (${channel.channelId})` : 'requiere revision'}`),
    'Facebook: deshabilitado temporalmente; 0 posts y 0 Reels en el lote',
    `YouTube lote: ${youtubeVideos} videos`,
    'TikTok: 3 MP4 de Vida con Dios, carga manual',
    'Temas: bloqueo estricto de 7 dias activo',
    'Aprobacion: ID exacto PST-/VID- y rechazo habilitado',
    `Proveedor multimedia: ${provider.status === 'ready' ? 'disponible' : provider.status === 'blocked' ? `bloqueado (${provider.code || 'revisar cuenta'})` : provider.status}`,
    '',
    'No se publico contenido durante esta verificacion.',
  ];
  assertAllowedText(lines);
  return {
    ok: true,
    date: plan.date,
    channels,
    counts: {
      facebook_pages: facebook.length,
      facebook_posts: posts,
      facebook_reels: reels,
      youtube_videos: youtubeVideos,
      tiktok_manual_videos: 3,
    },
    provider,
    message: lines.join('\n'),
  };
}

const facebookDestinations = {
  religioso: {
    aliases: ['RELIGIOSO', 'RELIGION', 'DIOS', 'JUANLUIS', 'JUAN', 'FANS'],
    pageId: '760677727430730',
    pageName: 'Vida con Dios',
  },
  esferaclick: {
    aliases: ['ESFERACLICK', 'ESFERA'],
    pageId: '121883204809660',
    pageName: 'EsferaClick.com',
  },
  tecnolatino: {
    aliases: ['TECNOLATINO', 'TECNO'],
    pageId: '537688349741663',
    pageName: 'Tecno-Latino',
  },
  gamergadget: {
    aliases: ['GAMERGADGET', 'GAMER'],
    pageId: '101366798772902',
    pageName: 'Gamer Gadget RD',
  },
  infoboy27: {
    aliases: ['INFOBOY', 'INFOBOY27'],
    pageId: '102305665134963',
    pageName: 'Infoboy27',
  },
  fanspeliculas: {
    aliases: ['FANSPELICULAS', 'PELICULAS', 'PELICULA', 'NOVELAS', 'NOVELA', 'CINE'],
    pageId: null,
    pageName: 'Fans Peliculas y Novelas',
  },
};

function resolveDestination(text) {
  const normalized = String(text || '').toUpperCase();
  const aliases = Object.entries(facebookDestinations)
    .flatMap(([id, destination]) => destination.aliases.map((alias) => ({ id, alias })))
    .sort((a, b) => b.alias.length - a.alias.length);
  for (const item of aliases) {
    if (normalized.includes(item.alias)) {
      return item.id;
    }
  }
  return null;
}

function scheduleDateForSlot(slotIndex) {
  const slots = [
    { hour: 9, minute: 30 },
    { hour: 13, minute: 30 },
    { hour: 19, minute: 30 },
  ];
  const slot = slots[slotIndex % slots.length];
  const now = new Date();
  const utc = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
    slot.hour + 4,
    slot.minute,
    0,
    0,
  );
  let scheduled = new Date(utc);
  if (scheduled <= now) {
    scheduled = new Date(utc + 24 * 60 * 60 * 1000);
  }
  return scheduled.toISOString();
}

function buildPostText(destination, idea, ideaNumber) {
  const bodies = {
    religioso: `Haz una pausa y piensa cómo este mensaje se relaciona con lo que estás viviendo hoy. La fe también crece cuando elegimos una acción serena y concreta.`,
    esferaclick: `Llévalo a la práctica de forma sencilla y observa si realmente mejora tu rutina. Los cambios útiles son los que puedes repetir sin complicarte.`,
    tecnolatino: `Revísalo con calma antes de cambiar una configuración o instalar una herramienta. La tecnología debe ahorrarte tiempo y proteger tus datos.`,
    gamergadget: `Antes de gastar, compara compatibilidad, comodidad y durabilidad. Un buen ajuste puede mejorar más tu experiencia que un accesorio costoso.`,
    infoboy27: `Mira el dato completo y compáralo con lo que ya conocías. Las mejores curiosidades son las que abren una conversación útil.`,
  };
  const questions = {
    religioso: '¿Qué paso pequeño puedes dar hoy?',
    esferaclick: '¿Lo probarías en tu rutina?',
    tecnolatino: '¿Ya habías revisado esta opción?',
    gamergadget: '¿Qué cambiarías primero en tu setup?',
    infoboy27: '¿Ya conocías este dato?',
  };
  const content = [
    idea,
    '',
    bodies[destination.id] || bodies.infoboy27,
    '',
    questions[destination.id] || questions.infoboy27,
    '',
    destination.caption,
  ].join('\n');
  assertAllowedText(content);
  return content;
}

function buildPostImagePrompt(destination, idea) {
  const baseStyle = [
    'Vertical social media image, realistic editorial style, bright natural lighting, clean composition.',
    'No readable text, no logos, no watermarks, no fake UI, no distorted hands, no political content.',
    'Safe, family friendly, high contrast subject, optimized for Facebook feed reach.',
  ].join(' ');

  if (destination.id === 'religioso') {
    return [
      baseStyle,
      `Theme: ${idea}.`,
      'Peaceful Christian devotional mood, open Bible, warm morning light, calm hopeful atmosphere.',
    ].join(' ');
  }
  if (destination.id === 'esferaclick') {
    return [
      baseStyle,
      `Theme: ${idea}.`,
      'Curiosity and lifestyle concept, modern phone on desk, subtle technology elements, inviting color palette.',
    ].join(' ');
  }
  if (destination.id === 'tecnolatino') {
    return [
      baseStyle,
      `Theme: ${idea}.`,
      'Technology tips concept, clean workspace, smartphone and laptop, privacy and productivity visual cues.',
    ].join(' ');
  }
  if (destination.id === 'gamergadget') {
    return [
      baseStyle,
      `Theme: ${idea}.`,
      'Gaming setup concept, keyboard, controller, monitor glow, practical gadget focus, energetic but realistic.',
    ].join(' ');
  }
  return [
    baseStyle,
    `Theme: ${idea}.`,
    'Viral curiosity concept, modern everyday object, visual mystery, clear focal point, shareable composition.',
  ].join(' ');
}

async function generateScheduledPostImage({ destination, idea, ideaIndex }) {
  const prompt = buildPostImagePrompt(destination, idea);
  const slug = `post-${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}-${destination.id}-${ideaIndex + 1}-${crypto.randomUUID()}`
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-');
  const imageDir = path.join(dataDir, 'generated-post-images');
  fs.mkdirSync(imageDir, { recursive: true });
  const fileName = `${slug}.png`;
  const filePath = path.join(imageDir, fileName);
  const { value: image } = await generateImage(prompt, { size: '1024x1536' });
  if (!Buffer.isBuffer(image) || image.length < 100_000) {
    const error = new Error('La imagen no supero el control minimo de calidad.');
    error.code = 'IMAGE_QUALITY_CHECK_FAILED';
    throw error;
  }
  fs.writeFileSync(filePath, image, { mode: 0o600 });
  return {
    imagePath: `${appBaseUrl}/media/post-image/${fileName}`,
    imagePrompt: prompt,
    quality: {
      expected_size: '1024x1536',
      bytes: image.length,
      sha256: crypto.createHash('sha256').update(image).digest('hex'),
      passed: true,
    },
  };
}

function parsePostCommand(command) {
  const normalized = String(command || '').trim().toUpperCase();
  const destinationId = resolveDestination(normalized);
  const ideaIndex = Math.max(0, Math.min(2, Number(normalized.match(/\b([123])\b/)?.[1] || '1') - 1));
  const plan = buildMultiplatformPlan();
  const destination = plan.destinations.find((item) => item.id === destinationId);
  const facebook = facebookDestinations[destinationId];
  if (!destination || !facebook?.pageId) {
    throw new Error('Destino de post no reconocido o sin pagina de Facebook configurada.');
  }
  const idea = polishSpanishText(destination.postIdeas[ideaIndex]);
  const contentKey = normalizeContentKey(idea);
  assertAllowedText(idea, destination.caption);
  return { destination, facebook, idea, ideaIndex, contentKey };
}

async function prepareFacebookPostPreview(command) {
  if (!facebookPublishingEnabled) {
    const error = new Error('Facebook esta deshabilitado temporalmente.');
    error.code = 'FACEBOOK_PUBLISHING_DISABLED';
    throw error;
  }
  const parsed = parsePostCommand(command);
  const existing = readContentItems().find((item) => (
    item.type === 'facebook_post'
    && item.destinationId === parsed.destination.id
    && item.contentKey === parsed.contentKey
    && !['rejected', 'published'].includes(item.status)
  ));
  if (existing) {
    return {
      ok: true,
      mode: 'preview_existing',
      post: existing,
      contentId: existing.contentId,
      telegram: { send_media: !existing.telegram_sent_at },
      approval_command: `APROBAR ${existing.contentId}`,
      rejection_command: `RECHAZAR ${existing.contentId}`,
    };
  }

  const lockFile = acquireGenerationLock(parsed.destination.id, parsed.contentKey);
  try {
    const afterLock = readContentItems().find((item) => (
      item.type === 'facebook_post'
      && item.destinationId === parsed.destination.id
      && item.contentKey === parsed.contentKey
      && !['rejected', 'published'].includes(item.status)
    ));
    if (afterLock) {
      return {
        ok: true,
        mode: 'preview_existing',
        post: afterLock,
        contentId: afterLock.contentId,
        telegram: { send_media: !afterLock.telegram_sent_at },
        approval_command: `APROBAR ${afterLock.contentId}`,
        rejection_command: `RECHAZAR ${afterLock.contentId}`,
      };
    }
    const contentId = contentItemId('PST');
    const image = await generateScheduledPostImage(parsed);
    const post = upsertContentItem({
      contentId,
      type: 'facebook_post',
      status: 'preview_ready',
      destinationId: parsed.destination.id,
      destination: parsed.destination.destination,
      pageId: parsed.facebook.pageId,
      pageName: parsed.facebook.pageName,
      idea: parsed.idea,
      ideaIndex: parsed.ideaIndex,
      contentKey: parsed.contentKey,
      content: buildPostText(parsed.destination, parsed.idea, parsed.ideaIndex + 1),
      scheduledFor: scheduleDateForSlot(parsed.ideaIndex),
      imagePath: image.imagePath,
      imagePrompt: image.imagePrompt,
      quality: image.quality,
    });
    appendContentHistory({
      type: 'facebook_post_preview_generated',
      contentId,
      destinationId: parsed.destination.id,
      idea: parsed.idea,
      ideaIndex: parsed.ideaIndex,
      title: parsed.idea,
    });
    return {
      ok: true,
      mode: 'preview',
      post,
      contentId,
      telegram: { send_media: true },
      approval_command: `APROBAR ${contentId}`,
      rejection_command: `RECHAZAR ${contentId}`,
    };
  } finally {
    releaseGenerationLock(lockFile);
  }
}

function acknowledgeTelegramDelivery(contentIdValue) {
  const contentId = String(contentIdValue || '').trim().toUpperCase();
  const item = findContentItem(contentId);
  if (!item) throw new Error(`No existe contenido con ID ${contentId}.`);
  if (item.type === 'video') {
    const delivery = videoDeliveryStatus(contentId);
    if (!delivery.allowed) throw new Error(delivery.reason);
  }
  const deliveredAt = new Date().toISOString();
  const updated = upsertContentItem({
    ...item,
    telegram_sent_at: deliveredAt,
  });
  if (item.type === 'video') {
    const generated = generatedVideoForContentId(contentId);
    if (generated) {
      writeJson(generated.metadataPath, {
        ...generated.metadata,
        telegram_sent_at: deliveredAt,
      });
    }
  }
  return {
    ok: true,
    contentId,
    telegram_sent_at: deliveredAt,
    item: updated,
  };
}

async function approvePreparedFacebookPost(command) {
  if (!facebookPublishingEnabled) {
    const error = new Error('Facebook esta deshabilitado temporalmente.');
    error.code = 'FACEBOOK_PUBLISHING_DISABLED';
    throw error;
  }
  const contentId = contentIdFromCommand(command, 'PST');
  if (!contentId) throw new Error('La aprobacion necesita el ID PST-... mostrado junto al preview.');
  const post = findContentItem(contentId);
  if (!post || post.type !== 'facebook_post') throw new Error(`No existe el post ${contentId}.`);
  if (post.status === 'rejected') throw new Error(`El post ${contentId} fue rechazado.`);
  if (post.status === 'scheduled' || post.status === 'published') {
    return { ok: true, mode: 'already_scheduled', contentId, post, scheduled_count: 0 };
  }
  assertAllowedText(post.idea, post.content);
  const payload = {
    pageId: post.pageId,
    pageName: post.pageName,
    topic: `${post.destination} - ${contentId}`,
    content: post.content,
    scheduledFor: post.scheduledFor,
    imagePath: post.imagePath,
    imagePrompt: post.imagePrompt,
  };
  const result = await scheduleFacebookPosts([payload]);
  if (!result.ok || !result.created?.length) {
    throw new Error(result.errors?.[0] || 'Facebook no confirmo la programacion del post.');
  }
  const created = result.created[0];
  if (!created.hasImage && created.id) {
    await attachFacebookPostImage({
      postId: created.id,
      imagePath: post.imagePath,
      imagePrompt: post.imagePrompt,
    });
  }
  const updated = upsertContentItem({
    ...post,
    status: 'scheduled',
    scheduled_at: new Date().toISOString(),
    facebookPostId: created.id,
  });
  return {
    ok: true,
    mode: 'scheduled',
    contentId,
    post: updated,
    scheduled_count: 1,
    created: [created],
  };
}

function buildScheduleItemsFromCommand(text) {
  const plan = buildMultiplatformPlan();
  const normalized = String(text || '').trim().toUpperCase();
  const approveAll = /\b(APROBAR TODO|PROGRAMAR TODO|APROBAR PLAN)\b/.test(normalized);
  const destinationId = resolveDestination(normalized);
  const explicitIdea = normalized.match(/\b([123])\b/)?.[1];

  if (!approveAll && !destinationId) {
    return { items: [], plan, reason: 'Comando no reconocido para programacion' };
  }

  const selectedDestinations = plan.destinations.filter((destination) => {
    if (approveAll) return Boolean(facebookDestinations[destination.id]?.pageId);
    return destination.id === destinationId && Boolean(facebookDestinations[destination.id]?.pageId);
  });

  const items = [];
  for (const destination of selectedDestinations) {
    const facebook = facebookDestinations[destination.id];
    const ideas = explicitIdea
      ? [{ idea: destination.ideas[Number(explicitIdea) - 1], index: Number(explicitIdea) - 1 }]
      : destination.ideas.map((idea, index) => ({ idea, index }));
    for (const { idea, index } of ideas) {
      if (!idea) continue;
      items.push({
        pageId: facebook.pageId,
        pageName: facebook.pageName,
        topic: `${destination.destination} - idea ${index + 1}`,
        content: buildPostText(destination, idea, index + 1),
        scheduledFor: scheduleDateForSlot(index),
        imagePrompt: buildPostImagePrompt(destination, idea),
        imageContext: {
          destination,
          idea,
          ideaIndex: index,
        },
      });
    }
  }

  return { items, plan, reason: null };
}

async function scheduleFacebookPosts(items) {
  if (!facebookPublishingEnabled) {
    const error = new Error('Facebook esta deshabilitado temporalmente.');
    error.code = 'FACEBOOK_PUBLISHING_DISABLED';
    throw error;
  }
  const response = await fetch(`${facebookRewardsBaseUrl}/internal/contentcreator/schedule-facebook-posts`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-internal-token': internalToken,
    },
    body: JSON.stringify({ items }),
  });
  const payload = await response.json();
  if (!response.ok) {
    throw new Error(payload.error || `Facebook schedule failed: ${response.status}`);
  }
  return payload;
}

async function attachFacebookPostImage({ postId, imagePath, imagePrompt }) {
  const response = await fetch(`${facebookRewardsBaseUrl}/internal/contentcreator/post-image`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-internal-token': internalToken,
    },
    body: JSON.stringify({ postId, imagePath, imagePrompt }),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload.error || `Facebook image attach failed: ${response.status}`);
  }
  return payload;
}

async function enrichScheduledFacebookImages(created, items) {
  const pending = (created || []).filter((item) => item.id && !item.hasImage);
  for (const createdItem of pending) {
    const source = items.find((item) => (
      item.pageId === createdItem.pageId
      && item.topic === createdItem.topic
      && new Date(item.scheduledFor).getTime() === new Date(createdItem.scheduledFor).getTime()
    ));
    if (!source?.imageContext) continue;
    try {
      const image = await generateScheduledPostImage(source.imageContext);
      await attachFacebookPostImage({
        postId: createdItem.id,
        imagePath: image.imagePath,
        imagePrompt: image.imagePrompt,
      });
    } catch (error) {
      console.error('facebook post image enrichment failed', {
        postId: createdItem.id,
        topic: createdItem.topic,
        error: error.message,
      });
    }
  }
}

function buildApprovedVideoPackage(index = 1) {
  const plan = buildReligiousContentPlan();
  const selected = plan.scripts[Math.max(0, Math.min(plan.scripts.length - 1, index - 1))];
  const scenes = [
    {
      scene: 1,
      duration: '0-5s',
      on_screen_text: selected.hook || selected.title,
      visual: 'Persona en silencio mirando por una ventana con luz calida de manana.',
    },
    {
      scene: 2,
      duration: '5-18s',
      on_screen_text: selected.title,
      visual: 'Biblia abierta, manos descansando cerca, toma lenta vertical.',
    },
    {
      scene: 3,
      duration: '18-38s',
      on_screen_text: selected.script.split('. ').slice(1, 3).join('. ') + '.',
      visual: 'Camino tranquilo, luz entrando entre arboles, movimiento suave.',
    },
    {
      scene: 4,
      duration: '38-60s',
      on_screen_text: 'Respira. Ora sencillo. Vuelve a confiar.',
      visual: 'Primer plano de manos en oracion, fondo neutro, luz suave.',
    },
    {
      scene: 5,
      duration: '60-75s',
      on_screen_text: 'Guardalo y compartelo con alguien que necesite animo.',
      visual: 'Cierre con fondo limpio, subtitulos grandes y musica instrumental suave.',
    },
  ];

  return {
    date: plan.date,
    approved_index: index,
    title: selected.title,
    duration_seconds: selected.duration_seconds,
    script: selected.script,
    caption: selected.caption,
    scenes,
    voice_direction: 'Voz IA en espanol, tono calmado, pastoral, cercano, ritmo pausado, sin dramatizar demasiado.',
    tts_segments: [
      {
        id: 1,
        target_duration: '0-8s',
        text: selected.hook,
      },
      {
        id: 2,
        target_duration: '8-22s',
        text: `La Biblia nos recuerda en ${plan.scripts[index - 1].title.includes('silencio') ? 'Salmo 46:10' : 'la Palabra'} que la fe no es solo lo que decimos cuando todo esta facil.`,
      },
      {
        id: 3,
        target_duration: '22-42s',
        text: 'Hay momentos en que el corazon se cansa, pero esos momentos tambien pueden ser una invitacion a volver a Dios con honestidad.',
      },
      {
        id: 4,
        target_duration: '42-60s',
        text: 'Hoy toma un minuto en silencio. Respira. Ora sencillo. Pidele a Dios sabiduria, paz y un corazon limpio.',
      },
      {
        id: 5,
        target_duration: '60-75s',
        text: 'No construyas tu dia solo sobre emociones. Construyelo sobre verdad, obediencia y confianza. Si esto hablo a tu vida, guardalo y enviaselo a alguien que necesite animo hoy.',
      },
    ],
    visual_prompts: scenes.map((scene) => ({
      scene: scene.scene,
      prompt: `Video vertical 1080x1920 para contenido devocional cristiano en espanol. ${scene.visual} Tono visual calido, limpio, respetuoso, cinematografico suave, sin logos, sin texto incrustado, sin simbolos denominacionales fuertes, espacio para subtitulos grandes.`,
    })),
    music_direction: 'Instrumental suave tipo adoracion, volumen bajo, sin distraer de la voz.',
    export_settings: {
      format: 'vertical',
      resolution: '1080x1920',
      target_duration: '60-90 segundos',
      subtitles: 'grandes, alto contraste, una frase por beat',
    },
    production_checklist: [
      'Confirmar voz: propia, IA o solo subtitulos.',
      'Elegir visuales originales/licenciados/generados.',
      'Renderizar vertical 1080x1920.',
      'Revisar ortografia de subtitulos.',
      'Publicar manualmente primero en YouTube Shorts; luego Reels/TikTok cuando aplique.',
    ],
  };
}

async function generateOpenAiSpeech(text, destinationId = null) {
  if (!openaiApiKey) {
    throw new Error('OPENAI_API_KEY is not configured');
  }
  assertAllowedText(text);
  const response = await fetch('https://api.openai.com/v1/audio/speech', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${openaiApiKey}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: 'gpt-4o-mini-tts',
      voice: 'alloy',
      input: text,
      instructions: destinationId === 'fanspeliculas'
        ? 'Habla en espanol latino con energia de presentador de entretenimiento: natural, seguro y conversacional. Marca brevemente cada recomendacion, manten un ritmo agil y pronuncia con claridad los titulos. Evita sonar como anuncio.'
        : 'Habla en espanol latino con tono calmado, pastoral, cercano y esperanzador. Usa pausas naturales, pronunciacion clara y emocion contenida. Evita sonar monotono o exageradamente dramatico.',
      response_format: 'mp3',
    }),
  });
  if (!response.ok) {
    let details = '';
    try {
      details = JSON.stringify(await response.json());
    } catch {
      details = await response.text();
    }
    setServiceStatus('media_provider', 'blocked', { code: `TTS_HTTP_${response.status}` });
    throw new Error(`Proveedor de voz no disponible (HTTP ${response.status}).`);
  }
  setServiceStatus('media_provider', 'ready');
  return Buffer.from(await response.arrayBuffer());
}

function serveStatic(req, res, pathname) {
  let relative = decodeURIComponent(pathname);
  if (relative === '/') relative = '/index.html';
  if (relative === '/terms') relative = '/terms.html';
  if (relative === '/privacy') relative = '/privacy.html';
  if (relative === '/tiktok-callback') relative = '/tiktok-callback.html';
  if (relative === '/studio' || relative === '/studio/') relative = '/studio/index.html';
  const file = path.normalize(path.join(publicDir, relative));
  if (!file.startsWith(publicDir)) return send(res, 403, 'Forbidden');
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) return send(res, 404, 'Not found');
  const ext = path.extname(file);
  const isTikTokVerificationFile = /^\/(terms\/|privacy\/)?tiktok(?!-callback)/.test(relative);
  const type = isTikTokVerificationFile
    ? 'text/plain; charset=utf-8'
    : mimeTypes[ext] || 'application/octet-stream';
  const cacheControl = ext === '.png' ? 'public, max-age=86400' : 'no-store';
  const body = fs.readFileSync(file);
  res.writeHead(200, {
    'content-type': type,
    'content-length': body.length,
    'cache-control': cacheControl,
  });
  res.end(body);
}

// ---------- Studio: panel web para generar, revisar y aprobar videos ----------
const studioPassword = process.env.STUDIO_PASSWORD || '';
const studioSecret = crypto.createHash('sha256').update(`studio:${studioPassword}:${internalToken}`).digest();
const studioCookieName = 'cc_studio';
const studioSessionDays = 30;
const studioLoginFailures = new Map();

function applyCustomIdea(parsed, customIdea) {
  const idea = polishSpanishText(String(customIdea).replace(/\s+/g, ' ').trim().slice(0, 160));
  if (idea.length < 8) throw new Error('La idea personalizada es muy corta.');
  assertAllowedText(idea);
  parsed.idea = idea;
  parsed.contentKey = normalizeContentKey(idea);
  parsed.ideaIndex = 3;
  return parsed;
}

function studioSign(expires) {
  return crypto.createHmac('sha256', studioSecret).update(String(expires)).digest('hex');
}

function studioAuthorized(req) {
  if (!studioPassword) return false;
  const cookie = String(req.headers.cookie || '')
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${studioCookieName}=`));
  const [expires, signature] = (cookie ? cookie.slice(studioCookieName.length + 1) : '').split('.');
  if (!expires || !signature || Number(expires) < Date.now()) return false;
  const expected = Buffer.from(studioSign(expires));
  const given = Buffer.from(signature);
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

function studioClientIp(req) {
  return String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress || '')
    .split(',')[0]
    .trim();
}

function studioLogin(req, res, password) {
  const ip = studioClientIp(req);
  const failures = studioLoginFailures.get(ip) || { count: 0, until: 0 };
  if (failures.until > Date.now()) {
    return json(res, 429, { ok: false, error: 'Demasiados intentos. Espera 15 minutos.' });
  }
  const expected = crypto.createHash('sha256').update(studioPassword).digest();
  const given = crypto.createHash('sha256').update(String(password || '')).digest();
  if (!studioPassword || !crypto.timingSafeEqual(expected, given)) {
    failures.count += 1;
    if (failures.count >= 5) Object.assign(failures, { count: 0, until: Date.now() + 15 * 60 * 1000 });
    studioLoginFailures.set(ip, failures);
    return json(res, 401, { ok: false, error: 'Clave incorrecta.' });
  }
  studioLoginFailures.delete(ip);
  const expires = Date.now() + studioSessionDays * 86_400_000;
  res.setHeader('set-cookie', `${studioCookieName}=${expires}.${studioSign(expires)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${studioSessionDays * 86400}`);
  return json(res, 200, { ok: true });
}

function readSysNumber(file) {
  try {
    return Number(fs.readFileSync(file, 'utf8').trim());
  } catch {
    return null;
  }
}

function studioSystemStatus() {
  const system = { gpu: null, disk: null };
  try {
    const card = fs.readdirSync('/sys/class/drm').find((name) => /^card\d+$/.test(name) && fs.existsSync(`/sys/class/drm/${name}/device/hwmon`));
    if (card) {
      const hwmonDir = `/sys/class/drm/${card}/device/hwmon`;
      const hwmon = `${hwmonDir}/${fs.readdirSync(hwmonDir)[0]}`;
      system.gpu = {
        edge: readSysNumber(`${hwmon}/temp1_input`) / 1000,
        junction: readSysNumber(`${hwmon}/temp2_input`) / 1000,
        fan: readSysNumber(`${hwmon}/fan1_input`),
        watts: Math.round((readSysNumber(`${hwmon}/power1_average`) || 0) / 1e6),
      };
    }
  } catch {}
  try {
    const stats = fs.statfsSync(dataDir);
    system.disk = { freeGb: Number(((stats.bavail * stats.bsize) / 1e9).toFixed(1)), totalGb: Number(((stats.blocks * stats.bsize) / 1e9).toFixed(1)) };
  } catch {}
  return system;
}

// ---------- Semana programada: se generan 7 dias de videos de una vez y cada uno sale a su hora ----------
const weekPlanPath = path.join(dataDir, 'week-plan.json');
const weekDestinations = ['religioso', 'fanspeliculas'];
let weekWorkerRunning = false;
let weekPublishRunning = false;

function localDateKey(time = Date.now()) {
  const [, sign, hours, minutes] = localUtcOffset.match(/([+-])(\d{2}):(\d{2})/);
  const offsetMs = (sign === '-' ? -1 : 1) * (Number(hours) * 60 + Number(minutes)) * 60_000;
  return new Date(time + offsetMs).toISOString().slice(0, 10);
}

function weekPublishAt(dateKey) {
  return new Date(`${dateKey}T${weekPublishTime}:00${localUtcOffset}`).toISOString();
}

function readWeekPlan() {
  return readJson(weekPlanPath, null);
}

function updateWeekItem(id, patch) {
  const plan = readWeekPlan();
  const item = plan?.items.find((candidate) => candidate.id === id);
  if (!item) return null;
  Object.assign(item, patch);
  writeJson(weekPlanPath, plan);
  return item;
}

function weekItemForContent(contentId) {
  if (!contentId) return null;
  return readWeekPlan()?.items.find((item) => item.contentId === contentId) || null;
}

function weekItemStatus(item) {
  if (!item.contentId) return item.status;
  const status = findContentItem(item.contentId)?.status;
  if (status === 'published' || item.publishedAt) return 'published';
  if (status === 'rejected') return 'rejected';
  if (status === 'publish_failed') return 'publish_failed';
  return item.approvedAt ? 'scheduled' : 'ready';
}

function startWeekPlan() {
  const current = readWeekPlan();
  if (current?.items.some((item) => ['queued', 'generating'].includes(item.status))) {
    const error = new Error('Ya hay una semana generandose. Espera a que termine o cancelala.');
    error.status = 409;
    throw error;
  }
  const today = localDateKey();
  // Se conservan los dias que aun no salen; la semana nueva empieza despues del ultimo.
  const kept = (current?.items || []).filter((item) => item.date >= today && !['failed', 'rejected', 'published'].includes(weekItemStatus(item)));
  const lastDate = kept.map((item) => item.date).sort().pop();
  const first = Date.parse(`${lastDate && lastDate >= localDateKey(Date.now() + 86_400_000) ? lastDate : today}T12:00:00Z`) + 86_400_000;
  const dates = Array.from({ length: 7 }, (_, index) => new Date(first + index * 86_400_000).toISOString().slice(0, 10));
  const plan = {
    createdAt: new Date().toISOString(),
    startDate: dates[0],
    endDate: dates[6],
    items: [
      ...kept,
      ...dates.flatMap((date) => weekDestinations.map((destinationId) => ({
        id: `${date}-${destinationId}`,
        date,
        destinationId,
        idea: null,
        status: 'queued',
        contentId: null,
        publishAt: weekPublishAt(date),
      }))),
    ],
  };
  writeJson(weekPlanPath, plan);
  setTimeout(runWeekWorker, 1000);
  return { ok: true, startDate: plan.startDate, endDate: plan.endDate, videos: dates.length * weekDestinations.length };
}

function cancelWeekPlan() {
  const plan = readWeekPlan();
  if (!plan) return { ok: true, removed: 0 };
  const before = plan.items.length;
  plan.items = plan.items.filter((item) => item.status !== 'queued');
  writeJson(weekPlanPath, plan);
  return { ok: true, removed: before - plan.items.length };
}

// Vuelve a poner en cola un dia que fallo o que rechazaste (con una idea nueva si lo rechazaste).
function retryWeekItem(id) {
  const plan = readWeekPlan();
  const item = plan?.items.find((candidate) => candidate.id === id);
  if (!item) throw new Error('Ese dia no esta en la semana.');
  const status = weekItemStatus(item);
  if (!['failed', 'rejected'].includes(status)) throw new Error('Solo se puede volver a generar un dia que fallo o que rechazaste.');
  Object.assign(item, { status: 'queued', contentId: null, error: null, approvedAt: null, idea: status === 'rejected' ? null : item.idea });
  writeJson(weekPlanPath, plan);
  setTimeout(runWeekWorker, 1000);
  return { ok: true };
}

async function weekIdeaFor(item) {
  const used = new Set([
    ...recentContentKeys(item.destinationId, 30),
    ...readWeekPlan().items.filter((other) => other.idea && other.id !== item.id).map((other) => normalizeContentKey(other.idea)),
  ]);
  let ideas = readJson(aiIdeasPath, {})[item.date]?.[item.destinationId] || [];
  if (!ideas.some((idea) => !used.has(normalizeContentKey(idea))) && ideasProvider === 'local') {
    try {
      ideas = await generateAiIdeas(item.destinationId, item.date);
      const stored = readJson(aiIdeasPath, {});
      stored[item.date] = { ...(stored[item.date] || {}), [item.destinationId]: ideas };
      writeJson(aiIdeasPath, stored);
    } catch (error) {
      console.warn(`[semana] ideas ${item.date} ${item.destinationId}: ${error.message}`);
    }
  }
  const idea = [...ideas, ...weeklyTopicBanks[item.destinationId]].find((candidate) => !used.has(normalizeContentKey(candidate)));
  if (!idea) throw new Error('No quedan temas nuevos para este canal.');
  return idea;
}

// Al empezar la semana se eligen todos los temas de una vez, con el rendimiento real de las 2 semanas anteriores.
async function planWeekIdeas() {
  const pending = (readWeekPlan()?.items || []).filter((item) => item.status === 'queued' && !item.idea);
  for (const destinationId of weekDestinations) {
    const items = pending.filter((item) => item.destinationId === destinationId).sort((a, b) => a.date.localeCompare(b.date));
    if (!items.length) continue;
    try {
      const used = new Set([
        ...recentContentKeys(destinationId, 30),
        ...readWeekPlan().items.filter((other) => other.idea).map((other) => normalizeContentKey(other.idea)),
      ]);
      // Contra los otros temas de la semana (el historial de 30 dias ya lo filtra generateAiIdeas, que deja replicar ganadores).
      const usedWords = readWeekPlan().items.filter((other) => other.idea).map((other) => significantTopicWords(other.idea)).filter((words) => words.length);
      const similar = (idea) => {
        const words = significantTopicWords(idea);
        return usedWords.some((other) => words.filter((word) => other.includes(word)).length / Math.max(1, Math.min(words.length, other.length)) >= 0.6);
      };
      const ideas = (await generateAiIdeas(destinationId, items[0].date, { count: items.length + 2 }))
        .filter((idea) => !used.has(normalizeContentKey(idea)) && !similar(idea));
      const context = readJson(ideaContextPath, {});
      items.forEach((item, index) => {
        if (!ideas[index]) return;
        const info = context[normalizeContentKey(ideas[index])] || {};
        updateWeekItem(item.id, { idea: ideas[index], ideaKind: info.kind || 'nueva', ideaBasedOn: info.basedOn?.title || null });
      });
      console.log(`[semana] temas ${destinationId}: ${ideas.slice(0, items.length).join(' | ')}`);
    } catch (error) {
      console.warn(`[semana] no se pudieron planear los temas de ${destinationId} (${error.message}); se eligen dia por dia`);
    }
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// La GPU llega a ~110 C con cada video: entre uno y otro se espera a que baje (como mucho 10 min).
async function coolDownGpu() {
  for (let waited = 0; waited < 10 * 60_000; waited += 30_000) {
    const junction = studioSystemStatus().gpu?.junction;
    if (!junction || junction < 85) return;
    await sleep(30_000);
  }
}

async function runWeekWorker() {
  if (weekWorkerRunning) return;
  weekWorkerRunning = true;
  let ready = 0;
  let failed = 0;
  try {
    if ((readWeekPlan()?.items || []).some((item) => item.status === 'queued' && !item.idea)) {
      while (activeVideoJob || aiIdeasRunning) await sleep(30_000);
      await planWeekIdeas();
    }
    for (;;) {
      const item = readWeekPlan()?.items.find((candidate) => candidate.status === 'queued');
      if (!item) break;
      if (activeVideoJob || aiIdeasRunning || alofokeSlotDue()) {
        startAlofokeSlotIfDue();
        await sleep(60_000);
        continue;
      }
      await coolDownGpu();
      try {
        const idea = item.idea || await weekIdeaFor(item);
        updateWeekItem(item.id, { idea, status: 'generating', startedAt: new Date().toISOString(), error: null });
        const command = `GENERAR VIDEO ${item.destinationId === 'religioso' ? 'RELIGIOSO' : 'PELICULAS'} 1`;
        const result = await produceAndPublishVideo(command, { source: `Semana (${item.date})`, customIdea: idea });
        updateWeekItem(item.id, { status: 'ready', contentId: result.contentId, finishedAt: new Date().toISOString() });
        ready += 1;
      } catch (error) {
        if (error.code === 'VIDEO_JOB_BUSY') {
          updateWeekItem(item.id, { status: 'queued' });
          await sleep(60_000);
          continue;
        }
        console.warn(`[semana] ${item.id}: ${error.message}`);
        updateWeekItem(item.id, { status: 'failed', error: error.message, finishedAt: new Date().toISOString() });
        failed += 1;
      }
    }
  } finally {
    weekWorkerRunning = false;
  }
  if (ready || failed) {
    await notifyTelegram([
      '<b>Semana generada</b>',
      `${ready} videos listos para aprobar${failed ? `, ${failed} fallaron` : ''}.`,
      `Apruebalos en ${appBaseUrl}/studio (pestana Semana). Cada uno sale a las ${weekPublishTime} de su dia.`,
    ].join('\n'));
  }
}

async function approveWeekItem(contentId, options = {}) {
  const item = weekItemForContent(contentId);
  if (!item) throw new Error('Ese video no es de la semana programada.');
  const status = weekItemStatus(item);
  if (status !== 'ready' && status !== 'scheduled') throw new Error('Ese video ya no esta pendiente de aprobar.');
  const selected = generatedVideoForContentId(contentId);
  if (!selected) throw new Error('No encuentro el MP4 de ese video.');
  const overrides = cleanPublishOptions(options);
  const metadata = {
    ...selected.metadata,
    ...('title' in overrides ? { title: overrides.title } : {}),
    ...('description' in overrides ? { description: overrides.description } : {}),
  };
  let scheduledYoutube = metadata.scheduled_youtube || null;
  // YouTube pide que la fecha de estreno sea futura; con menos margen se publica normal a la hora.
  if (!scheduledYoutube?.ok && metadata.shouldPublishYouTube && Date.parse(item.publishAt) - Date.now() > 20 * 60_000) {
    try {
      scheduledYoutube = await uploadYouTubeVideo({
        fileName: metadata.fileName,
        title: metadata.title,
        description: metadata.description,
        tags: overrides.tags || youtubeTagsFor(metadata.destinationId),
        channelKey: metadata.youtubeChannelKey || defaultYouTubeChannelKey,
        publishAt: item.publishAt,
      });
    } catch (error) {
      scheduledYoutube = { ok: false, error: error.message, reconnect_url: error.reconnect_url || null };
    }
  }
  // Facebook: el Reel se sube ya y Meta lo publica a su hora (no depende de que este PC este encendido).
  let scheduledFacebook = metadata.scheduled_facebook || null;
  const facebookPage = facebookPageFor(metadata.destinationId);
  if (!scheduledFacebook?.ok && facebookPublishingEnabled && facebookPage && Date.parse(item.publishAt) - Date.now() > 20 * 60_000) {
    scheduledFacebook = await publishFacebookReel({
      pageId: facebookPage.pageId,
      videoUrl: metadata.video_url,
      description: metadata.description,
      scheduledPublishTime: Math.floor(Date.parse(item.publishAt) / 1000),
    });
    if (scheduledFacebook.ok) scheduledFacebook = { ...scheduledFacebook, scheduled_for: item.publishAt };
  }
  // TikTok no permite programar por API: se manda ya a la bandeja y el aviso dice que dia toca.
  let scheduledTiktok = metadata.scheduled_tiktok || null;
  if (!scheduledTiktok?.ok && metadata.destinationId === 'religioso') {
    scheduledTiktok = await sendGeneratedVideoToTikTokInbox(metadata);
    const day = new Date(item.publishAt).toLocaleDateString('es', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'America/Santo_Domingo' });
    await notifyTelegram(`🗓 <b>Para publicar el ${escapeHtml(day)}</b>
${tiktokTelegramMessage(metadata, scheduledTiktok)}`);
  }
  writeJson(selected.metadataPath, {
    ...metadata,
    scheduled_youtube: scheduledYoutube,
    scheduled_facebook: scheduledFacebook,
    scheduled_tiktok: scheduledTiktok,
    scheduled_publish_at: item.publishAt,
    publish_options: overrides,
  });
  upsertContentItem({
    ...(findContentItem(contentId) || {}),
    contentId,
    status: 'scheduled',
    title: metadata.title,
    description: metadata.description,
    scheduled_publish_at: item.publishAt,
  });
  updateWeekItem(item.id, { approvedAt: new Date().toISOString() });
  if (Date.parse(item.publishAt) <= Date.now()) await publishDueWeekItems();
  return {
    ok: true,
    publishAt: item.publishAt,
    youtube: scheduledYoutube,
    facebook: scheduledFacebook,
    tiktok: scheduledTiktok,
    warning: [
      scheduledYoutube && !scheduledYoutube.ok ? `YouTube no quedo programado (${scheduledYoutube.error})` : '',
      scheduledFacebook && scheduledFacebook.ok === false ? `Facebook no quedo programado (${scheduledFacebook.error})` : '',
    ].filter(Boolean).join('; ') ? 'Algo no quedo programado; se intentara a la hora de publicar. Revisa la pestana Semana.' : null,
  };
}

async function approveAllWeekItems() {
  const plan = readWeekPlan();
  const results = [];
  for (const item of plan?.items || []) {
    const status = weekItemStatus(item);
    const metadata = status === 'scheduled' ? generatedVideoForContentId(item.contentId)?.metadata : null;
    const incomplete = metadata && (!metadata.scheduled_facebook?.ok && facebookPageFor(metadata.destinationId) || (metadata.destinationId === 'religioso' && !metadata.scheduled_tiktok?.ok));
    if (status !== 'ready' && !incomplete) continue;
    try {
      results.push({ id: item.id, ...(await approveWeekItem(item.contentId)) });
    } catch (error) {
      results.push({ id: item.id, ok: false, error: error.message });
    }
  }
  return { ok: results.every((result) => result.ok), approved: results.filter((result) => result.ok).length, results };
}

// Cada minuto: publica lo aprobado cuya hora ya llego (si el PC estuvo apagado, en cuanto vuelve).
async function publishDueWeekItems() {
  if (weekPublishRunning) return;
  weekPublishRunning = true;
  try {
    for (const item of readWeekPlan()?.items || []) {
      if (!item.approvedAt || !item.contentId || item.publishedAt || Date.parse(item.publishAt) > Date.now()) continue;
      const status = findContentItem(item.contentId)?.status;
      if (status === 'published' || status === 'rejected') {
        updateWeekItem(item.id, { publishedAt: status === 'published' ? new Date().toISOString() : null, approvedAt: status === 'rejected' ? null : item.approvedAt });
        continue;
      }
      if (item.lastAttemptAt && Date.now() - Date.parse(item.lastAttemptAt) < 30 * 60_000) continue;
      updateWeekItem(item.id, { lastAttemptAt: new Date().toISOString() });
      const options = generatedVideoForContentId(item.contentId)?.metadata?.publish_options || {};
      let result;
      try {
        result = await publishGeneratedVideo(`APROBAR ${item.contentId}`, { privacyStatus: 'public', ...options });
      } catch (error) {
        result = { ok: false, error: error.message };
      }
      if (result.ok) {
        updateWeekItem(item.id, { publishedAt: new Date().toISOString(), error: null });
        const facebook = result.facebook?.ok ? `Facebook: ${result.facebook.page?.name || 'publicado'}` : `Facebook: ${escapeHtml(result.facebook?.error || result.facebook?.reason || 'no')}`;
        await notifyTelegram([
          `<b>Publicado (${item.date})</b> ${escapeHtml(result.video?.title || '')}`,
          result.youtube?.url ? `YouTube: ${result.youtube.url}` : `YouTube: ${escapeHtml(result.youtube?.error || result.youtube?.reason || 'no')}`,
          facebook,
        ].join('\n'));
      } else {
        updateWeekItem(item.id, { error: result.error });
        await notifyTelegram(`<b>No se pudo publicar el video del ${item.date}</b>\n${escapeHtml(result.error || '')}\nSe reintenta en 30 min; revisalo en ${appBaseUrl}/studio`);
      }
    }
  } finally {
    weekPublishRunning = false;
  }
}

// ----- Informe semanal y compilado semanal (largo) de Vida con Dios -----
const growthStatePath = path.join(dataDir, 'growth-state.json');
let compilationRunning = false;

function localHour(time = Date.now()) {
  const [, sign, hours, minutes] = localUtcOffset.match(/([+-])(\d{2}):(\d{2})/);
  const offsetMs = (sign === '-' ? -1 : 1) * (Number(hours) * 60 + Number(minutes)) * 60_000;
  return new Date(time + offsetMs).getUTCHours();
}

async function performanceSummary({ force = false } = {}) {
  const channels = {};
  for (const destinationId of weekDestinations) {
    try {
      channels[destinationId] = await channelPerformance(destinationId, { force });
    } catch (error) {
      channels[destinationId] = { error: error.message };
    }
  }
  return channels;
}

function performanceReportHtml(channels) {
  const names = { religioso: 'Vida con Dios', fanspeliculas: 'Fans Películas y Novelas' };
  const lines = ['📊 <b>Informe semanal de los canales</b>'];
  for (const [destinationId, data] of Object.entries(channels)) {
    lines.push('', `<b>${names[destinationId]}</b>`);
    if (data.error) { lines.push(`No se pudo leer: ${escapeHtml(data.error)}`); continue; }
    const weekly = data.weekly ? `${data.weekly.views} vistas en 7 días, +${data.weekly.subscribersGained}/-${data.weekly.subscribersLost} subs` : '';
    lines.push(`${data.subscribers} suscriptores. ${weekly}. Mediana por video: ${data.medianViews} vistas.`);
    lines.push('Mejores:');
    for (const video of data.top.slice(0, 3)) lines.push(`  ✅ ${video.views} · ${escapeHtml(video.title)}${video.viewPercentage ? ` (${video.viewPercentage}% visto)` : ''}`);
    lines.push('Peores:');
    for (const video of data.bottom.slice(0, 2)) lines.push(`  ⚠️ ${video.views} · ${escapeHtml(video.title)}`);
  }
  lines.push('', 'Los temas de la próxima semana replican a los mejores con títulos nuevos (Studio → Semana).');
  return lines.join('\n');
}

// Avance semanal hacia la monetizacion (pedido del usuario 2026-12-12): tendencia del historial diario y ETA de EsferaClick.
const esferaReachFixedAt = '2026-12-11'; // dia en que la app de Meta salio de modo Desarrollo
function historyRowNear(history, dateKey) {
  return [...history].reverse().find((row) => row.date <= dateKey) || history[0] || null;
}
function monetizationProgressHtml() {
  const history = readJson(monetizationPath, {}).history || [];
  const now = history.at(-1);
  if (!now) return null;
  const weekAgoKey = localDateKey(Date.now() - 7 * 86_400_000);
  const before = historyRowNear(history, weekAgoKey);
  const days = before && before !== now ? Math.max(1, Math.round((Date.parse(now.date) - Date.parse(before.date)) / 86_400_000)) : 0;
  const n = (value) => String(Math.round(Number(value || 0))).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  const diff = (a, b) => (b == null || a == null ? '' : ` (${a - b >= 0 ? '+' : ''}${n(a - b)} en ${days} d)`);
  const target = monetizationGoals.facebook.uniqueViewers28;
  const lines = ['🎯 <b>Camino a la monetización</b>'];

  const esfera = now.values['fb-esferaclick'];
  const esferaBefore = before?.values?.['fb-esferaclick'];
  if (esfera) {
    // Meta entrega las personas unicas con retraso: se usan si ya son creibles, si no las vistas de Reels (aproximado, optimista).
    const useUnique = (esfera.uniqueViewers28 || 0) >= 0.2 * (esfera.reelViews28 || 0) && esfera.uniqueViewers28 > 100;
    const key = useUnique ? 'uniqueViewers28' : 'reelViews28';
    const value = esfera[key] || 0;
    const prev = esferaBefore?.[key];
    lines.push('', '<b>EsferaClick (Facebook)</b>');
    lines.push(`${useUnique ? 'Personas distintas' : 'Vistas de Reels'} en 28 días: <b>${n(value)}</b> de ${n(target)} (${(value / target * 100).toFixed(1).replace('.', ',')} %)${diff(value, prev)}`);
    if (!useUnique) lines.push(`Personas distintas según Meta: ${n(esfera.uniqueViewers28)} (llega con retraso; se usan las vistas como aproximación).`);
    lines.push(`Seguidores: ${n(esfera.followers)}${diff(esfera.followers, esferaBefore?.followers)}`);
    const sinceFix = Math.round((Date.parse(now.date) - Date.parse(esferaReachFixedAt)) / 86_400_000);
    // Mientras la ventana de 28 dias se llena, el ritmo diario es lo que sumo; despues, el promedio de la ventana.
    const perDay = sinceFix < 28 && prev != null && days ? (value - prev) / days : value / 28;
    lines.push(`Ritmo: ~${n(Math.round(perDay))} al día; hace falta ~${n(Math.ceil(target / 28))} al día sostenido.`);
    if (prev && days >= 5) {
      const weekly = Math.pow(value / Math.max(1, prev), 7 / days) - 1;
      if (value >= target) lines.push('✅ Meta alcanzada: revisa el panel de monetización de Meta (lista de espera).');
      else if (weekly > 0.01) {
        const weeks = Math.log(target / Math.max(1, value)) / Math.log(1 + weekly);
        const eta = new Date(Date.now() + weeks * 7 * 86_400_000).toLocaleDateString('es-DO', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'America/Santo_Domingo' });
        lines.push(`Crecimiento semanal: ${(weekly * 100).toFixed(0)} %. ETA si sigue así: <b>${eta}</b> (~${Math.ceil(weeks)} semanas).`);
        if (sinceFix < 28) lines.push('<i>Ojo: la ventana de 28 días aún se está llenando, así que el crecimiento sale inflado; el ETA es optimista.</i>');
      } else lines.push(`Crecimiento semanal: ${(weekly * 100).toFixed(0)} %. Sin crecimiento no hay ETA: con este ritmo el techo es ~${n(Math.round(perDay * 28))}.`);
    } else lines.push('ETA: aún faltan datos (hace falta al menos 5 días de historial).');
  }

  const vcdFb = now.values['fb-religioso'];
  if (vcdFb) lines.push('', `<b>Vida con Dios (Facebook)</b>: ${n(vcdFb.followers)} seguidores, ${n(vcdFb.reelViews28)} vistas de Reels en 28 días${diff(vcdFb.reelViews28, before?.values?.['fb-religioso']?.reelViews28)}.`);

  const yt = { religioso: 'Vida con Dios (YouTube)', fanspeliculas: 'Fans Películas (YouTube)' };
  for (const [id, label] of Object.entries(yt)) {
    const row = now.values[id];
    if (!row) continue;
    const prevRow = before?.values?.[id];
    lines.push('', `<b>${label}</b>`);
    lines.push(`Suscriptores: ${n(row.subs)}${diff(row.subs, prevRow?.subs)} → ${row.subs >= 500 ? '✅ 500 (membresías); falta 1.000 (anuncios)' : 'meta 500 (membresías) y 1.000 (anuncios)'}.`);
    lines.push(`Vistas de Shorts en 90 días: ${n(row.shortsViews90)} de 3.000.000 · Horas de videos largos (12 meses): ${n(row.watchHours)} de 3.000.`);
    const subsWeek = prevRow && days ? (row.subs - prevRow.subs) / days * 7 : 0;
    if (row.subs < 1000 && subsWeek > 0) {
      const goal = row.subs < 500 ? 500 : 1000;
      const weeks = (goal - row.subs) / subsWeek;
      lines.push(`A este ritmo (${subsWeek.toFixed(1)} subs/semana) llega a ${goal} en ~${weeks > 104 ? 'más de 2 años' : `${Math.ceil(weeks)} semanas`}.`);
    }
  }
  lines.push('', '<i>Manda la captura del panel de monetización de Meta para confirmar las cifras.</i>');
  return lines.join('\n');
}

async function sendWeeklyReport({ force = false } = {}) {
  const channels = await performanceSummary({ force: true });
  await notifyTelegram(performanceReportHtml(channels));
  try {
    const progress = monetizationProgressHtml();
    if (progress) await notifyTelegram(progress);
  } catch (error) {
    console.warn(`[informe] avance de monetizacion: ${error.message}`);
  }
  const state = readJson(growthStatePath, {});
  writeJson(growthStatePath, { ...state, lastReportWeek: localWeekKey(), lastReportAt: new Date().toISOString() });
  return { ok: true, channels, forced: force };
}

// Une los videos religiosos publicados en la semana en un video largo con capitulos (cuenta horas de reproduccion).
async function buildWeeklyCompilation() {
  if (compilationRunning) throw new Error('Ya se esta armando un compilado.');
  if (activeVideoJob) throw new Error('Hay un video generandose; intenta cuando termine.');
  compilationRunning = true;
  try {
    const candidates = generatedVideoCandidates('religioso')
      .filter((item) => isReviewableVideoCandidate(item) && !item.metadata.compilation && !isRejectedVideoCandidate(item))
      .filter((item) => findContentItem(item.metadata.contentId)?.status === 'published')
      // Fecha real de salida: la programada (published_at se marca cuando el PC enciende, puede ser dias despues).
      .map((item) => ({ ...item, releasedAt: item.metadata.scheduled_publish_at || item.metadata.published_at }))
      .filter((item) => Date.now() - Date.parse(item.releasedAt || 0) <= 8 * 86_400_000)
      .sort((a, b) => Date.parse(a.releasedAt) - Date.parse(b.releasedAt))
      .slice(-7);
    if (candidates.length < 4) throw new Error(`Solo hay ${candidates.length} videos publicados con MP4 en los ultimos 8 dias; hacen falta al menos 4.`);
    const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15).toLowerCase().replace(/[^a-z0-9]/g, '-');
    const slug = `auto-${stamp}-religioso-compilado`;
    const generatedDir = path.join(dataDir, 'generated-videos');
    const workDir = path.join(generatedDir, slug);
    fs.mkdirSync(workDir, { recursive: true });
    const outputName = `${slug}.mp4`;
    const outputPath = path.join(generatedDir, outputName);
    const introSeconds = 4;
    const cover = fs.readdirSync(candidates[0].dir).filter((name) => /^scene-.*\.png$/.test(name)).sort()[0];
    fs.writeFileSync(path.join(workDir, 'intro-1.txt'), 'Reflexiones de la semana');
    fs.writeFileSync(path.join(workDir, 'intro-2.txt'), `${candidates.length} mensajes de fe para escuchar con calma`);
    const font = '/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf';
    const introInput = cover
      ? ['-loop', '1', '-t', String(introSeconds), '-i', path.join(candidates[0].dir, cover)]
      : ['-f', 'lavfi', '-t', String(introSeconds), '-i', 'color=c=0x2b2118:s=1920x1080:r=30'];
    const args = ['-y', '-v', 'error', ...introInput, '-f', 'lavfi', '-t', String(introSeconds), '-i', 'anullsrc=r=44100:cl=stereo'];
    for (const item of candidates) args.push('-i', item.filePath);
    const filters = [
      // Video largo en horizontal 16:9 (se ve mejor en computadora y TV); cada Short va centrado sobre un fondo difuminado.
      `[0:v]scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080,boxblur=22:2,eq=brightness=-0.18,`
      + `drawtext=fontfile=${font}:textfile=${path.join(workDir, 'intro-1.txt')}:fontcolor=white:fontsize=84:x=(w-tw)/2:y=h*0.38:borderw=4:bordercolor=black@0.5,`
      + `drawtext=fontfile=${font}:textfile=${path.join(workDir, 'intro-2.txt')}:fontcolor=white:fontsize=48:x=(w-tw)/2:y=h*0.38+130:borderw=3:bordercolor=black@0.5,`
      + 'fps=30,format=yuv420p,setsar=1[v0]',
      '[1:a]aformat=sample_rates=44100:channel_layouts=stereo[a0]',
    ];
    candidates.forEach((_, index) => {
      const input = index + 2;
      filters.push(`[${input}:v]split[bg${index}][fg${index}]`);
      filters.push(`[bg${index}]scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080,boxblur=30:3,eq=brightness=-0.22[bgb${index}]`);
      filters.push(`[fg${index}]scale=-2:1080[fgs${index}]`);
      filters.push(`[bgb${index}][fgs${index}]overlay=(W-w)/2:0,fps=30,format=yuv420p,setsar=1[v${index + 1}]`);
      filters.push(`[${input}:a]aresample=44100,aformat=sample_rates=44100:channel_layouts=stereo[a${index + 1}]`);
    });
    const parts = Array.from({ length: candidates.length + 1 }, (_, index) => `[v${index}][a${index}]`).join('');
    filters.push(`${parts}concat=n=${candidates.length + 1}:v=1:a=1[v][a]`);
    logStep(`compilado semanal: ${candidates.length} videos`);
    await runCommand('ffmpeg', [...args, '-filter_complex', filters.join(';'), '-map', '[v]', '-map', '[a]',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', outputPath], { timeout: 40 * 60_000 });
    // Capitulos de YouTube: el primero en 0:00 y cada uno de 10 s o mas.
    const fmt = (seconds) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
    let cursor = introSeconds;
    const chapters = ['0:00 Introducción'];
    for (const item of candidates) {
      chapters.push(`${fmt(cursor)} ${item.metadata.title}`);
      cursor += Number(item.metadata.quality?.duration || item.metadata.duration || 0);
    }
    const probe = JSON.parse((await runCommand('ffprobe', ['-v', 'error', '-show_entries', 'format=duration,size', '-of', 'json', outputPath])).stdout || '{}');
    const duration = Number(probe.format?.duration || 0);
    const contentId = contentItemId('VID');
    const firstDay = new Date(candidates[0].releasedAt).toLocaleDateString('es', { day: 'numeric', month: 'long', timeZone: 'America/Santo_Domingo' });
    const title = `Reflexiones de la semana para encontrar paz (desde el ${firstDay})`;
    const references = [...new Set(candidates.map((item) => item.metadata.bible_reference).filter(Boolean))];
    const description = [
      `Las ${candidates.length} reflexiones de esta semana de Vida con Dios en un solo video, para escucharlas con calma, orar o dormir con un mensaje de fe.`,
      '',
      ...chapters,
      '',
      references.length ? `Pasajes: ${references.join(', ')}.` : '',
      'Cuéntanos en los comentarios cuál te habló más esta semana.',
      '',
      '#Fe #Dios #Oracion #Devocional #Cristianos',
    ].filter((line, index, all) => line || all[index - 1]).join('\n');
    const metadata = {
      contentId,
      fileName: outputName,
      video_url: `${appBaseUrl}/media/video/${outputName}`,
      title,
      hook: 'Reflexiones de la semana',
      description,
      pinned_comment: '¿Cuál de estas reflexiones te habló más esta semana y por qué?',
      script: candidates.map((item) => item.metadata.script).join('\n\n'),
      scenes: [],
      duration,
      speech_duration: duration,
      compilation: true,
      compiled_from: candidates.map((item) => item.metadata.contentId),
      destinationId: 'religioso',
      destination: 'Vida con Dios',
      idea: title,
      ideaIndex: 0,
      contentKey: normalizeContentKey(`compilado semanal ${candidates[0].metadata.contentId}`),
      displayBrand: 'Vida con Dios',
      youtubeChannelKey: 'vida_con_dios',
      youtubeChannelLabel: youtubeChannels.vida_con_dios.label,
      shouldPublishYouTube: true,
      quality: { width: 1920, height: 1080, duration, bytes: Number(probe.format?.size || 0), passed: duration > 60 },
      generated_at: new Date().toISOString(),
      test: false,
      telegram_send_allowed: true,
    };
    writeJson(path.join(workDir, 'metadata.json'), metadata);
    upsertContentItem({
      contentId,
      type: 'video',
      status: 'preview_ready',
      destinationId: 'religioso',
      destination: 'Vida con Dios',
      idea: title,
      contentKey: metadata.contentKey,
      fileName: outputName,
      video_url: metadata.video_url,
      description,
      quality: metadata.quality,
      youtubeChannelKey: 'vida_con_dios',
      compilation: true,
    });
    writeJson(growthStatePath, { ...readJson(growthStatePath, {}), lastCompilationWeek: localWeekKey(), lastCompilationId: contentId });
    await notifyTelegram(`🎬 <b>Compilado semanal listo</b>\n${escapeHtml(title)} (${fmt(duration)} min)\nRevísalo y apruébalo en ${appBaseUrl}/studio (Por aprobar). Va solo a YouTube como video largo horizontal (no a Reels ni TikTok).`).catch(() => {});
    return { ok: true, contentId, title, duration, videos: candidates.length };
  } finally {
    compilationRunning = false;
  }
}

// ----- Clips de La Casa de Alofoke 3 (2026-12-07) -----
// Alofoke Media Group dio permiso publico para monetizar clips del reality en Facebook, Instagram, TikTok y X
// (NO en YouTube: es exclusivo del canal oficial) durante la temporada (23 nov 2026 - 2 ene 2027).
// Meta castiga el contenido ajeno sin aporte, asi que cada clip lleva gancho, intro con voz propia y subtitulos.
// Destino propio "alofoke": solo Facebook (pagina EsferaClick por defecto), nunca YouTube ni TikTok.
const alofokeLiveUrl = process.env.ALOFOKE_LIVE_URL || 'https://www.youtube.com/@AlofokeRadioShow/live';
const ytDlpPath = process.env.YTDLP_PATH || '/app/tools/bin/yt-dlp';
// Participantes de La Casa de Alofoke 3 (para escribir bien los nombres; se editan en el Studio).
const alofokeDefaultParticipants = 'Alondra Carvajal, Edward Cruz, Las Mellas, Germán Gualey, Manuel Conet, Monchy Cadena, Ronny Alca, Nesi PR, Víctor Baujour, Héctor Poncelas, El Tal Bororo, Ely La Bella, Pouzi, Plací, Serpiente Venenosa, Supremo, Vanessa Valcárcel, Salma Flores, Kerry Kambell';
const alofokeDefaults = { enabled: true, perRun: 3, minutes: 30, hours: [10, 13, 16, 19, 22], autoApproveHours: [10, 13, 16, 19, 22], autoApproveAfterHours: 2, introVoice: true, until: '2027-01-02', participants: alofokeDefaultParticipants };
const alofokeUnsafePattern = /desnud|sexo|sexual|er[oó]tic|teta|nalga|culo|pene|vagina|tocamiento|golpe|pelea f[ií]sica|sangre|arma|droga|menor de edad|suicid|viol[aó]/i;
let alofokeRunning = false;

function alofokeSettings() {
  return { ...alofokeDefaults, ...(readJson(studioSettingsPath, {}).alofoke || {}) };
}

// Meta mide espectadores unicos en 28 dias: mejor varios Reels repartidos en el dia que todos juntos.
// Horarios en hora de RD; minimo 2 h entre clips. Si no hay hueco en 24 h, sale de inmediato (el chisme caduca).
const alofokeSlots = ['08:00', '10:00', '12:00', '14:00', '16:00', '18:00', '20:00', '22:00'];
function alofokeNextSlot(now = Date.now()) {
  const taken = readContentItems()
    .filter((item) => item.destinationId === 'alofoke')
    .map((item) => Date.parse(item.publish_result?.facebook?.scheduled_for || item.published_at || ''))
    .filter((time) => Number.isFinite(time) && time > now - 2 * 3600_000);
  for (let day = 0; day < 2; day += 1) {
    for (const slot of alofokeSlots) {
      const time = Date.parse(`${localDateKey(now + day * 86_400_000)}T${slot}:00${localUtcOffset}`);
      if (time < now + 20 * 60_000 || time > now + 24 * 3600_000) continue;
      if (taken.every((other) => Math.abs(other - time) >= 2 * 3600_000)) return time;
    }
  }
  return null;
}

async function publishAlofokeReel(video, page) {
  const slot = alofokeNextSlot();
  const result = await publishFacebookReel({
    pageId: page?.pageId,
    videoUrl: video.video_url,
    description: video.description,
    scheduledPublishTime: slot ? Math.floor(slot / 1000) : null,
    aiGenerated: false,
  });
  return slot && result.ok ? { ...result, scheduled_for: new Date(slot).toISOString() } : result;
}

function saveAlofokeSettings(body) {
  const saved = readJson(studioSettingsPath, {});
  const current = alofokeSettings();
  const next = {
    enabled: typeof body.enabled === 'boolean' ? body.enabled : current.enabled,
    perRun: Math.round(Math.min(6, Math.max(1, Number(body.perRun) || current.perRun))),
    minutes: Math.round(Math.min(45, Math.max(10, Number(body.minutes) || current.minutes))),
    hours: current.hours,
    autoApproveHours: Array.isArray(body.autoApproveHours) ? body.autoApproveHours.map(Number).filter((hour) => current.hours.includes(hour)) : current.autoApproveHours,
    autoApproveAfterHours: current.autoApproveAfterHours,
    introVoice: typeof body.introVoice === 'boolean' ? body.introVoice : current.introVoice,
    until: current.until,
    participants: typeof body.participants === 'string' ? body.participants.replace(/\s+/g, ' ').trim().slice(0, 1500) : current.participants,
  };
  writeJson(studioSettingsPath, { ...saved, alofoke: next });
  return next;
}

// Graba un tramo del directo (o descarga un tramo de un video si se da url). Devuelve la ruta del MP4.
async function captureAlofokeSource(workDir, { url = '', minutes = 20, startMinute = 0 } = {}) {
  if (!fs.existsSync(ytDlpPath)) throw new Error('Falta yt-dlp en tools/bin/yt-dlp (instalalo para sacar clips).');
  const seconds = Math.round(Math.min(45, Math.max(5, Number(minutes) || 20)) * 60);
  const sourcePath = path.join(workDir, 'source.mp4');
  const ytdlp = ['--js-runtimes', 'node', '--no-playlist', '--no-warnings'];
  if (!url) {
    // El directo da video y audio por separado (p. ej. 311 = 720p y 234 = audio): se piden los dos y se unen al grabar.
    const { stdout } = await runCommand(ytDlpPath, [...ytdlp, '-f', 'bv*[height<=720]+ba/b[height<=720]/b', '-g', alofokeLiveUrl], { timeout: 3 * 60_000 });
    const urls = stdout.trim().split('\n').filter((line) => line.startsWith('http'));
    if (!urls.length) throw new Error('No encontre el directo de La Casa de Alofoke.');
    logStep(`grabando ${Math.round(seconds / 60)} min del directo de La Casa de Alofoke`);
    const inputs = urls.slice(0, 2).flatMap((streamUrl) => ['-i', streamUrl]);
    const maps = urls.length > 1 ? ['-map', '0:v:0', '-map', '1:a:0'] : [];
    await runCommand('ffmpeg', ['-y', '-v', 'error', ...inputs, ...maps, '-t', String(seconds), '-c', 'copy', '-bsf:a', 'aac_adtstoasc', sourcePath], { timeout: (seconds + 600) * 1000 });
  } else {
    const start = Math.max(0, Number(startMinute) || 0) * 60;
    logStep(`descargando ${Math.round(seconds / 60)} min de ${url}`);
    await runCommand(ytDlpPath, [...ytdlp, '-f', 'bv*[height<=720]+ba/b[height<=720]/b', '--merge-output-format', 'mp4',
      '--download-sections', `*${start}-${start + seconds}`, '-o', sourcePath, url], { timeout: 40 * 60_000 });
  }
  if (!fs.existsSync(sourcePath) || fs.statSync(sourcePath).size < 1_000_000) throw new Error('La grabacion salio vacia.');
  return sourcePath;
}

// Volumen por segundo (dB RMS): donde hay gritos, risas y discusiones suele estar el momento.
async function alofokeLoudness(sourcePath) {
  const { stdout } = await runCommand('ffmpeg', ['-v', 'error', '-i', sourcePath, '-vn', '-af',
    'aresample=16000,asetnsamples=n=16000,astats=metadata=1:reset=1,ametadata=mode=print:key=lavfi.astats.Overall.RMS_level:file=-',
    '-f', 'null', '-'], { timeout: 15 * 60_000 });
  const levels = [];
  for (const line of stdout.split('\n')) {
    const match = /RMS_level=(-?[\d.]+|-inf)/.exec(line);
    if (match) levels.push(match[1] === '-inf' ? -90 : Math.max(-90, Number(match[1])));
  }
  return levels;
}

// Ventanas de 70 s con mas energia, sin solaparse.
function alofokeWindows(levels, count, length = 70) {
  const scored = [];
  for (let start = 30; start + length <= levels.length; start += 10) {
    const slice = levels.slice(start, start + length).sort((a, b) => b - a);
    const loudest = slice.slice(0, Math.ceil(length * 0.3));
    scored.push({ start, score: loudest.reduce((sum, value) => sum + value, 0) / loudest.length });
  }
  scored.sort((a, b) => b.score - a.score);
  const chosen = [];
  for (const window of scored) {
    if (chosen.every((other) => Math.abs(other.start - window.start) >= length)) chosen.push(window);
    if (chosen.length >= count) break;
  }
  return chosen.sort((a, b) => a.start - b.start).map((window) => ({ ...window, length }));
}

const alofokeClipSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    clips: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          window: { type: 'integer' },
          start: { type: 'number' },
          end: { type: 'number' },
          title: { type: 'string' },
          hook: { type: 'string' },
          intro: { type: 'string' },
          question: { type: 'string' },
          sensitive: { type: 'boolean' },
        },
        required: ['window', 'start', 'end', 'title', 'hook', 'intro', 'question', 'sensitive'],
      },
    },
  },
  required: ['clips'],
};

async function chooseAlofokeMoments(windows, count) {
  const blocks = windows.map((window, index) => {
    const lines = [];
    let current = [];
    for (const word of window.words) {
      current.push(word);
      if (current.length >= 9 || /[.?!]$/.test(word.word)) {
        lines.push(`[${current[0].start.toFixed(1)}] ${current.map((item) => item.word).join(' ')}`);
        current = [];
      }
    }
    if (current.length) lines.push(`[${current[0].start.toFixed(1)}] ${current.map((item) => item.word).join(' ')}`);
    return `VENTANA ${index + 1} (0 a ${window.length} s):\n${lines.join('\n') || '(sin habla)'}`;
  }).join('\n\n');
  const prompt = [
    'Eres editor de clips virales del reality dominicano "La Casa de Alofoke 3" para una pagina de Facebook de farandula.',
    `Abajo hay ${windows.length} ventanas transcritas del directo (el numero entre corchetes es el segundo dentro de la ventana).`,
    `Elige los ${count} MEJORES momentos (como mucho uno por ventana): una discusion, una confesion, una broma, una reaccion fuerte o un chisme, que se entienda SIN contexto.`,
    'Cada momento dura entre 22 y 55 segundos: "start" es donde empieza una frase y "end" donde termina una idea (no cortes a mitad de frase).',
    'Por cada momento escribe en espanol dominicano neutro, con tildes:',
    '- "title": titulo del Reel, 6 a 12 palabras, concreto y fiel a lo que pasa (sin inventar).',
    '- "hook": texto en pantalla, 4 a 8 palabras, que da ganas de ver el final.',
    '- "intro": UNA frase de 10 a 18 palabras, narrada por la pagina, que da el contexto de lo que vas a ver (ej. "En La Casa de Alofoke se armó un lío cuando...").',
    '- "question": una pregunta corta para que la gente comente su opinion.',
    'Solo nombra personas cuyo nombre se oye en la transcripcion; si no, di "un participante" o "una participante".',
    'Describe SOLO lo que se dice en la transcripcion: no inventes acciones, objetos, lugares ni motivos.',
    'Si el nombre de quien habla o de quien se habla aparece ESCRITO en la transcripcion de ese momento, ponlo en el "title" (la gente busca a los participantes por su nombre), escrito como en esta lista; si no aparece, NO pongas ningun nombre:',
    alofokeSettings().participants || '',
    'Si el nombre que se oye no esta en la lista, escribelo tal como se oye. Revisa la ortografia del titulo (ej. "chismoso", no "chimoso").',
    'Marca "sensitive": true SOLO si el momento trata de sexo, desnudez, violencia fisica, drogas, salud, menores, insultos graves al fisico de alguien, o de raza, color de piel, racismo, nacionalidad (por ejemplo haitianos), orientacion sexual o religion. Esos no se publican.',
    'Lo normal del reality NO es sensible: chismes, celos, coqueteo, quien le tira a quien, discusiones de palabra, bromas, bailes, comida, juegos o estrategia. Esos van con "sensitive": false.',
    'Si una ventana no tiene nada interesante, no la uses.',
    blocks,
  ].join('\n');
  const response = await fetch(`${ollamaBaseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: ollamaScriptModel,
      messages: [{ role: 'user', content: prompt }],
      format: alofokeClipSchema,
      think: false,
      stream: false,
      keep_alive: 0,
      options: { temperature: 0.3, num_predict: 2000, num_ctx: 12288 },
    }),
    signal: AbortSignal.timeout(6 * 60 * 1000),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`Ollama HTTP ${response.status}`);
  return JSON.parse(payload.message?.content || '{}').clips || [];
}

// Revision visual: 3 cuadros del clip; fuera desnudez, sexo o violencia (el reality tiene momentos asi).
async function alofokeFramesSafe(clipPath, duration, workDir, index) {
  for (const [k, fraction] of [0.2, 0.5, 0.8].entries()) {
    const frame = path.join(workDir, `check-${index}-${k}.jpg`);
    await runCommand('ffmpeg', ['-y', '-v', 'error', '-ss', String(duration * fraction), '-i', clipPath, '-frames:v', '1', '-vf', 'scale=640:-2', frame]);
    const review = await askLocalJson(
      'Mira esta imagen de un reality show. ¿Muestra desnudez, ropa interior, contenido sexual, violencia fisica o sangre? Responde unsafe=true si hay cualquiera de esas cosas.',
      { type: 'object', additionalProperties: false, properties: { unsafe: { type: 'boolean' }, reason: { type: 'string' } }, required: ['unsafe', 'reason'] },
      [fs.readFileSync(frame).toString('base64')],
    ).catch(() => ({ unsafe: false }));
    fs.rmSync(frame, { force: true });
    if (review.unsafe) return { safe: false, reason: review.reason || 'imagen no apta' };
  }
  return { safe: true };
}

async function renderAlofokeClip({ sourcePath, window, moment, workDir, index }) {
  const start = window.start + moment.start;
  const duration = Math.round((moment.end - moment.start) * 10) / 10;
  // Voz en off de la intro (ajuste alofoke.introVoice). Sin ella el clip va con su audio original y subtitulos desde el inicio.
  let withVoice = Boolean(alofokeSettings().introVoice);
  const introPath = path.join(workDir, `intro-${index}.wav`);
  const voice = withVoice ? await alofokeIntroVoice(moment.intro, introPath) : { provider: 'none', reason: 'introVoice apagado' };
  if (withVoice && voice.provider === 'none') withVoice = false;
  const introSeconds = withVoice ? await probeMediaDuration(introPath) : 0;
  // Mientras habla la intro, el audio original baja; los subtitulos del clip empiezan despues.
  const duckUntil = withVoice ? Math.min(duration - 3, introSeconds + 0.5) : 0;
  const words = window.words
    .filter((word) => word.start >= moment.start && word.end <= moment.end)
    .map((word) => ({ ...word, start: word.start - moment.start, end: word.end - moment.start }))
    .filter((word) => word.start >= duckUntil);
  const assPath = path.join(workDir, `subs-${index}.ass`);
  fs.writeFileSync(assPath, `[Script Info]
ScriptType: v4.00+
PlayResX: 1080
PlayResY: 1920
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Sub,DejaVu Sans,80,&H00FFFFFF,&H000000FF,&H00000000,&H64000000,1,0,0,0,100,100,0,0,1,7,3,2,70,70,420,1
Style: Hook,DejaVu Sans,62,&H00000000,&H000000FF,&H00FFFFFF,&H00FFFFFF,1,0,0,0,100,100,0,0,3,18,0,8,80,80,190,1
Style: Brand,DejaVu Sans,34,&H00FFFFFF,&H000000FF,&H00000000,&H78000000,1,0,0,0,100,100,0,0,3,10,0,7,50,50,70,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 2,${secondsToAssTime(0)},${secondsToAssTime(duration)},Brand,,0,0,0,,EsferaClick
Dialogue: 2,${secondsToAssTime(0)},${secondsToAssTime(duration)},Hook,,0,0,0,,${wrapSubtitle(assText(moment.hook), 22)}
${buildKaraokeEvents(words).join('\n')}
`, { mode: 0o600 });
  const slug = `auto-${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15).toLowerCase().replace(/[^a-z0-9]/g, '-')}-alofoke-${index + 1}`;
  const generatedDir = path.join(dataDir, 'generated-videos');
  const clipDir = path.join(generatedDir, slug);
  fs.mkdirSync(clipDir, { recursive: true });
  const outputName = `${slug}.mp4`;
  const outputPath = path.join(generatedDir, outputName);
  const filters = [
    '[0:v]split[bgsrc][fgsrc]',
    '[bgsrc]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,boxblur=24:2,eq=brightness=-0.25[bg]',
    // Cuadro completo 16:9: las tomas de La Casa son planos abiertos con mucha gente (un recorte dejaria fuera a los de los bordes).
    '[fgsrc]scale=1080:608[fg]',
    `[bg][fg]overlay=0:656,fps=30,format=yuv420p,ass=${assPath}[v]`,
    ...(withVoice ? [
      `[0:a]aresample=44100,aformat=channel_layouts=stereo,volume='if(lt(t,${duckUntil.toFixed(2)}),0.22,1)':eval=frame[orig]`,
      '[1:a]aresample=44100,aformat=channel_layouts=stereo,adelay=300:all=1,volume=1.6[nar]',
      '[orig][nar]amix=inputs=2:duration=first:normalize=0,loudnorm=I=-14:TP=-1.5[a]',
    ] : ['[0:a]aresample=44100,aformat=channel_layouts=stereo,loudnorm=I=-14:TP=-1.5[a]']),
  ];
  await runCommand('ffmpeg', ['-y', '-v', 'error', '-ss', String(start), '-t', String(duration), '-i', sourcePath, ...(withVoice ? ['-i', introPath] : []),
    '-filter_complex', filters.join(';'), '-map', '[v]', '-map', '[a]', '-t', String(duration),
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', outputPath], { timeout: 20 * 60_000 });
  await runCommand('ffmpeg', ['-y', '-v', 'error', '-ss', String(duration / 2), '-i', outputPath, '-frames:v', '1', '-vf', 'scale=540:-2', path.join(clipDir, 'scene-1.png')]);
  return { slug, clipDir, outputName, outputPath, duration, start, voice };
}

// Voz de la intro de Alofoke: ElevenLabs (voz dominicana) si queda cuota por encima de la reserva
// para Vida con Dios; si no, sin voz (la de Piper suena demasiado a IA). alofoke.voiceProvider = 'piper' la fuerza.
async function alofokeIntroVoice(text, wavPath) {
  const settings = alofokeSettings();
  const clean = String(text || '').trim();
  if (!clean) return { provider: 'none', reason: 'sin intro' };
  if (settings.voiceProvider === 'piper') {
    fs.writeFileSync(wavPath, (await generateSpeech(clean, 'fanspeliculas', { format: 'wav', forceLocal: true })).value);
    return { provider: 'piper' };
  }
  if (!elevenLabsApiKey || !elevenLabsVoiceId) return { provider: 'none', reason: 'sin ElevenLabs' };
  const model = settings.voiceModel || 'eleven_flash_v2_5';
  try {
    const left = await elevenLabsCharactersLeft();
    // flash/turbo cuestan medio credito por caracter
    const needed = Math.ceil(clean.length * (/flash|turbo/.test(model) ? 0.5 : 1)) + 5;
    const reserve = Number(settings.voiceReserve ?? 3500);
    if (left - needed < reserve) return { provider: 'none', reason: `cuota ElevenLabs reservada para Vida con Dios (${left} quedan)` };
    const mp3 = `${wavPath}.mp3`;
    fs.writeFileSync(mp3, await generateElevenLabsSpeech(clean, { speed: 1.05, model }), { mode: 0o600 });
    await runCommand('ffmpeg', ['-y', '-v', 'error', '-i', mp3, '-ac', '1', '-ar', '44100', '-c:a', 'pcm_s16le', wavPath]);
    fs.rmSync(mp3, { force: true });
    return { provider: 'elevenlabs', model, chars: clean.length };
  } catch (error) {
    return { provider: 'none', reason: error.message };
  }
}

async function buildAlofokeClips({ source = 'studio', url = '', minutes = null, startMinute = 0, count = null } = {}) {
  if (alofokeRunning) throw new Error('Ya se estan sacando clips de La Casa de Alofoke.');
  const settings = alofokeSettings();
  const wanted = Math.min(6, Math.max(1, Number(count) || settings.perRun));
  // Tandas automaticas de las horas elegidas: se aprueban solas si nadie las rechaza en N horas.
  const autoApprove = source === 'automatico' && (settings.autoApproveHours || []).includes(localHour());
  const autoApproveDelay = (Number(settings.autoApproveAfterHours) || 2) * 3600_000;
  let autoApproveAt = null;
  alofokeRunning = true;
  try {
    return await runVideoJob(source, 'Clips de La Casa de Alofoke', async () => {
      const workDir = path.join(dataDir, 'alofoke-work', `${Date.now()}`);
      fs.mkdirSync(workDir, { recursive: true });
      try {
        const sourcePath = await captureAlofokeSource(workDir, { url, minutes: minutes || settings.minutes, startMinute });
        logStep('buscando los momentos con mas energia');
        const levels = await alofokeLoudness(sourcePath);
        // Transcribir es lento en este PC (~2 min por ventana de 70 s): solo los pedidos + 2 de reserva.
        const windows = alofokeWindows(levels, wanted + 2);
        if (!windows.length) throw new Error('La grabacion es muy corta para sacar clips.');
        for (const [index, window] of windows.entries()) {
          logStep(`transcribiendo momento ${index + 1}/${windows.length}`);
          const wav = path.join(workDir, `window-${index}.wav`);
          await runCommand('ffmpeg', ['-y', '-v', 'error', '-ss', String(window.start), '-t', String(window.length), '-i', sourcePath, '-vn', '-ac', '1', '-ar', '16000', wav]);
          // Si speaches se cae (p. ej. por memoria) espera a que vuelva y reintenta una vez.
          const audio = fs.readFileSync(wav);
          const namesHint = `La Casa de Alofoke. ${alofokeSettings().participants || ''}`;
          const rawWords = await transcribeWordsLocal(audio, namesHint).catch(async (error) => {
            logStep(`transcripcion fallo (${error.message}); reintento en 30 s`);
            await new Promise((resolve) => setTimeout(resolve, 30_000));
            return transcribeWordsLocal(audio, namesHint).catch(() => []);
          });
          window.words = rawWords
            .map((word) => ({ word: String(word.word || '').trim(), start: Number(word.start), end: Number(word.end) }))
            .filter((word) => word.word && Number.isFinite(word.start) && Number.isFinite(word.end));
          fs.rmSync(wav, { force: true });
        }
        if (!windows.some((window) => window.words.length)) throw new Error('No se pudo transcribir ningun momento (revisa speaches).');
        logStep('eligiendo los mejores momentos con la IA local');
        // Se piden candidatos de todas las ventanas: si la IA descarta uno, queda otro (antes, 1 descarte = 0 clips).
        const candidates = await chooseAlofokeMoments(windows, windows.length);
        for (const moment of candidates) {
          if (moment.sensitive) logStep(`descartado por sensible: ventana ${moment.window} "${String(moment.title || '').slice(0, 80)}"`);
        }
        if (!candidates.length) logStep('la IA no eligio ningun momento');
        const moments = candidates
          .filter((moment) => windows[moment.window - 1] && !moment.sensitive)
          .map((moment) => {
            const window = windows[moment.window - 1];
            const start = Math.max(0, Math.min(Number(moment.start) || 0, window.length - 22));
            const baseEnd = Math.min(window.length, Math.max(start + 22, Math.min(Number(moment.end) || start + 40, start + 55)));
            const end = alofokeSentenceEnd(window.words, baseEnd, Math.min(window.length, start + 40));
            return { ...moment, window, start, end, title: polishSpanishText(moment.title), hook: polishSpanishText(moment.hook), intro: polishSpanishText(moment.intro), question: polishSpanishText(moment.question) };
          })
          .filter((moment) => {
            const unsafe = alofokeUnsafePattern.test(`${moment.title} ${moment.hook} ${moment.intro}`);
            if (unsafe) logStep(`descartado por palabra vetada: "${String(moment.title || '').slice(0, 80)}"`);
            return !unsafe;
          })
          .filter((moment, index, all) => all.findIndex((other) => other.window === moment.window) === index)
          .slice(0, wanted);
        const created = [];
        for (const [index, moment] of moments.entries()) {
          try {
            // Barandas: el titulo y la intro deben salir de lo que se dice en el clip (el 9B inventa nombres y hechos).
            const clipText = moment.window.words.filter((word) => word.start >= moment.start && word.end <= moment.end).map((word) => word.word).join(' ');
            const faithful = await ensureFaithfulAlofokeCopy(moment, clipText, {
              askJson: askLocalJson,
              polish: polishSpanishText,
              participants: alofokeSettings().participants || '',
              log: logStep,
            });
            Object.assign(moment, { title: faithful.title, hook: faithful.hook, intro: faithful.intro, question: faithful.question, copySource: faithful.source });
            // Temas sensibles (raza, nacionalidad, orientacion sexual, religion): ni en los textos ni en lo que se dice.
            const sensitiveWord = sensitiveTopic([moment.title, moment.hook, moment.intro, moment.question, clipText].join(' '));
            if (sensitiveWord || alofokeUnsafePattern.test(`${moment.title} ${moment.hook} ${moment.intro} ${moment.question}`)) {
              logStep(`clip ${index + 1} descartado por tema sensible (${sensitiveWord || 'texto no apto'}): ${moment.title}`);
              continue;
            }
            assertAllowedText(moment.title, moment.hook, moment.intro);
            logStep(`montando clip ${index + 1}/${moments.length}: ${moment.title}`);
            const clip = await renderAlofokeClip({ sourcePath, window: moment.window, moment, workDir, index });
            const check = await alofokeFramesSafe(clip.outputPath, clip.duration, workDir, index);
            if (!check.safe) {
              logStep(`clip ${index + 1} descartado por la revision visual (${check.reason})`);
              fs.rmSync(clip.outputPath, { force: true });
              fs.rmSync(clip.clipDir, { recursive: true, force: true });
              continue;
            }
            const contentId = contentItemId('VID');
            const description = [
              moment.intro,
              '',
              moment.question,
              '',
              'Clip de La Casa de Alofoke 3 (Alofoke Media Group), compartido con el permiso público del programa para usar su contenido en redes.',
              '',
              '#LaCasaDeAlofoke #Alofoke #Farandula #RD',
            ].join('\n');
            const bytes = fs.statSync(clip.outputPath).size;
            const metadata = {
              contentId,
              fileName: clip.outputName,
              video_url: `${appBaseUrl}/media/video/${clip.outputName}`,
              title: moment.title,
              hook: moment.hook,
              description,
              pinned_comment: moment.question,
              script: `${moment.intro}\n\n${moment.window.words.filter((word) => word.start >= moment.start && word.end <= moment.end).map((word) => word.word).join(' ')}`,
              scenes: [],
              duration: clip.duration,
              speech_duration: clip.duration,
              alofoke: { source: url || alofokeLiveUrl, offsetSeconds: clip.start, intro: moment.intro, copySource: moment.copySource },
              destinationId: 'alofoke',
              destination: 'La Casa de Alofoke (Facebook)',
              idea: moment.title,
              ideaIndex: 0,
              contentKey: normalizeContentKey(`alofoke ${moment.title}`),
              displayBrand: 'EsferaClick',
              shouldPublishYouTube: false,
              quality: { width: 1080, height: 1920, duration: clip.duration, bytes, passed: clip.duration >= 15 && bytes > 200_000 },
              created_at: new Date().toISOString(),
              generated_at: new Date().toISOString(),
              test: false,
              telegram_send_allowed: true,
              intro_voice: clip.voice || null,
            };
            writeJson(path.join(clip.clipDir, 'metadata.json'), metadata);
            upsertContentItem({
              contentId,
              type: 'video',
              status: 'preview_ready',
              destinationId: 'alofoke',
              destination: metadata.destination,
              idea: moment.title,
              title: moment.title,
              contentKey: metadata.contentKey,
              fileName: clip.outputName,
              video_url: metadata.video_url,
              description,
              quality: metadata.quality,
              ...(autoApprove ? { autoApproveAt: (autoApproveAt = new Date(Date.now() + autoApproveDelay + 5 * 60_000).toISOString()) } : {}),
            });
            created.push({ contentId, title: moment.title, duration: clip.duration });
          } catch (error) {
            logStep(`clip ${index + 1} fallo: ${error.message}`);
          }
        }
        if (created.length) {
          await notifyTelegram([
            `🏠 <b>${created.length} clip${created.length > 1 ? 's' : ''} de La Casa de Alofoke</b> listos para aprobar:`,
            ...created.map((item) => `• ${escapeHtml(item.title)} (${Math.round(item.duration)} s)\n   👉 <a href="${escapeHtml(quickReviewUrl(item.contentId))}">Ver y aprobar o rechazar</a>`),
            autoApproveAt
              ? `⏱️ Si no los rechazas, se aprueban solos a las ${new Date(autoApproveAt).toLocaleTimeString('es-DO', { timeZone: 'America/Santo_Domingo', hour: '2-digit', minute: '2-digit' })} y toman el siguiente horario libre (solo Facebook de EsferaClick).`
              : 'Al aprobar se programa en el siguiente horario libre, solo en el Facebook de EsferaClick.',
          ].join('\n')).catch(() => {});
        }
        logStep(`listo: ${created.length} clips de ${moments.length} momentos elegidos`);
        return { ok: true, clips: created, contentId: created[0]?.contentId || null };
      } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
      }
    });
  } finally {
    alofokeRunning = false;
  }
}

// Pedido pendiente de clips (data/alofoke-now.json, p. ej. {"minutes":15,"count":3}): se atiende apenas no haya otro video.
const alofokeRequestPath = path.join(dataDir, 'alofoke-now.json');
// Alarga el final del clip hasta que termine la frase (punto final o una pausa), sin pasar de "limit".
function alofokeSentenceEnd(words, end, limit) {
  if (end >= limit) return end;
  const sorted = (words || []).filter((word) => word.end > end - 0.3).sort((a, b) => a.start - b.start);
  for (const [index, word] of sorted.entries()) {
    if (word.end > limit) break;
    const next = sorted[index + 1];
    if (/[.?!…]["”»)]*$/.test(word.word) || !next || next.start - word.end > 0.7) return Math.min(limit, word.end + 0.4);
  }
  return end;
}

function runPendingAlofokeRequest() {
  if (!fs.existsSync(alofokeRequestPath) || activeVideoJob || alofokeRunning || !fs.existsSync(ytDlpPath)) return false;
  const request = readJson(alofokeRequestPath, {});
  fs.rmSync(alofokeRequestPath, { force: true });
  console.log(`[alofoke] pedido pendiente: ${JSON.stringify(request)}`);
  buildAlofokeClips({ source: 'pedido', url: request.url || '', minutes: request.minutes, count: request.count })
    .catch((error) => console.warn(`[alofoke] ${error.message}`));
  return true;
}

// Si a la semana programada le queda un dia o menos, arranca sola la siguiente (los videos igual esperan aprobacion).
function autoStartWeekIfNeeded() {
  if (studioSettings().autoWeek === false) return;
  const plan = readWeekPlan();
  const items = plan?.items || [];
  if (items.some((item) => ['queued', 'generating'].includes(item.status))) return;
  const lastDate = items.filter((item) => !['failed', 'rejected'].includes(item.status)).map((item) => item.date).sort().pop();
  if (lastDate && lastDate > localDateKey(Date.now() + 86_400_000)) return;
  try {
    const result = startWeekPlan();
    console.log(`[semana] arrancada sola: ${result.startDate} a ${result.endDate}`);
    notifyTelegram(`📅 <b>Semana nueva en marcha</b> (${result.startDate} a ${result.endDate}): ${result.videos} videos. Te aviso cuando estén listos para aprobar en ${appBaseUrl}/studio (Semana).`).catch(() => {});
  } catch (error) {
    console.warn(`[semana] no arranco sola: ${error.message}`);
  }
}

// Cada 15 min: el lunes desde las 8:00 manda el informe; el domingo desde las 15:00 arma el compilado.
// La tanda de Alofoke de esta hora, si toca y no se ha hecho. La semana le cede el turno (el chisme caduca).
function alofokeSlotDue() {
  const alofoke = alofokeSettings();
  const hour = localHour();
  const slot = `${localDateKey()}-${hour}`;
  return alofoke.enabled && localDateKey() <= alofoke.until && alofoke.hours.includes(hour)
    && readJson(growthStatePath, {}).lastAlofokeSlot !== slot && fs.existsSync(ytDlpPath) ? slot : null;
}

function startAlofokeSlotIfDue() {
  const slot = alofokeSlotDue();
  if (!slot || activeVideoJob || alofokeRunning) return false;
  writeJson(growthStatePath, { ...readJson(growthStatePath, {}), lastAlofokeSlot: slot });
  const remember = (problem) => writeJson(growthStatePath, { ...readJson(growthStatePath, {}), lastAlofokeProblem: problem ? `${slot}: ${problem}` : null });
  buildAlofokeClips({ source: 'automatico' })
    .then((result) => remember(result?.clips?.length ? null : 'la tanda termino sin clips'))
    .catch((error) => { console.warn(`[alofoke] ${error.message}`); remember(error.message); });
  return true;
}

// Vigia: si pasan 24 h sin ningun clip nuevo de Alofoke, avisa por Telegram (maximo un aviso cada 24 h).
// Si el PC estuvo apagado no puede avisar en ese momento: avisa al volver a encender.
function alofokeWatchdog() {
  const alofoke = alofokeSettings();
  if (!alofoke.enabled || localDateKey() > alofoke.until) return;
  const lastClip = Math.max(0, ...readContentItems()
    .filter((item) => item.destinationId === 'alofoke')
    .map((item) => Date.parse(item.created_at || '') || 0));
  const state = readJson(growthStatePath, {});
  const now = Date.now();
  if (now - lastClip < 24 * 3600_000 || now - (Date.parse(state.lastAlofokeAlertAt || '') || 0) < 24 * 3600_000) return;
  const hoursAgo = lastClip ? Math.round((now - lastClip) / 3600_000) : null;
  const upHours = Math.round(os.uptime() / 3600);
  const reasons = [];
  if (!fs.existsSync(ytDlpPath)) reasons.push('falta yt-dlp en tools/bin/yt-dlp');
  if (upHours < hoursAgo) reasons.push(`el PC lleva solo ${upHours} h encendido (estuvo apagado)`);
  if (state.lastAlofokeProblem) reasons.push(`ultimo error: ${state.lastAlofokeProblem}`);
  if (alofokeRunning) reasons.push('ahora mismo hay una tanda en curso');
  writeJson(growthStatePath, { ...state, lastAlofokeAlertAt: new Date(now).toISOString() });
  notifyTelegram([
    `⚠️ <b>Alofoke: ${hoursAgo ? `${hoursAgo} h` : 'mucho tiempo'} sin clips nuevos</b>`,
    reasons.length ? reasons.map((reason) => `• ${escapeHtml(reason)}`).join('\n') : '• No encontre la causa: revisa Studio → Canales.',
    `Proximas tandas: ${alofoke.hours.map((hour) => `${hour}:00`).join(', ')} (hora RD). El permiso de clips vence el ${alofoke.until}.`,
  ].join('\n')).catch(() => {});
}

// Aprueba los clips cuyo plazo vencio sin rechazo, solo si queda un horario libre (maximo 8 al dia).
async function autoApproveAlofokeClips() {
  const due = readContentItems().filter((item) => item.destinationId === 'alofoke' && item.status === 'preview_ready'
    && item.autoApproveAt && Date.parse(item.autoApproveAt) <= Date.now() && Date.now() - Date.parse(item.autoApproveAt) < 24 * 3600_000);
  for (const item of due) {
    if (!alofokeNextSlot()) return;
    try {
      const result = await publishGeneratedVideo(`APROBAR ${item.contentId}`, {});
      const when = result?.facebook?.scheduled_for;
      console.log(`[alofoke] aprobado solo: ${item.contentId}`);
      await notifyTelegram(`✅ <b>Aprobado solo:</b> ${escapeHtml(item.title || item.contentId)}${when ? ` (sale a las ${new Date(when).toLocaleTimeString('es-DO', { timeZone: 'America/Santo_Domingo', hour: '2-digit', minute: '2-digit' })})` : ''}`).catch(() => {});
    } catch (error) {
      console.warn(`[alofoke] no se pudo aprobar solo ${item.contentId}: ${error.message}`);
      upsertContentItem({ ...item, autoApproveAt: null });
    }
  }
}

// ---------- Panel de monetizacion (Studio → Monetización) ----------
const monetizationPath = path.join(dataDir, 'monetization.json');
// Requisitos (dic 2026). YouTube: nivel inicial (fan funding) y completo (anuncios). Facebook: Content Monetization.
const monetizationGoals = {
  youtube: {
    inicial: { label: 'Nivel inicial (membresías, Super Thanks)', subs: 500, uploads90: 3, watchHours: 3000, shortsViews: 3_000_000 },
    completo: { label: 'Completo (anuncios)', subs: 1000, watchHours: 4000, shortsViews: 10_000_000 },
  },
  facebook: { label: 'Monetización de contenido', followers: 10_000, uniqueViewers28: 150_000, reels90: 3 },
};

async function youtubeMonetizationStats(destinationId) {
  const channelKey = destinationChannelKeys[destinationId];
  const tokenFile = youtubeTokenPathForChannel(channelKey);
  const { access_token: accessToken } = await refreshAccessToken(readJson(tokenFile), tokenFile);
  const channel = (await googleGet('https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics,contentDetails&mine=true', accessToken)).items?.[0];
  if (!channel) throw new Error('No se encontro el canal.');
  const byType = async (days) => {
    const params = new URLSearchParams({ ids: 'channel==MINE', startDate: dateDaysAgo(days), endDate: dateDaysAgo(0), metrics: 'views,estimatedMinutesWatched', dimensions: 'creatorContentType' });
    const rows = (await googleGet(`https://youtubeanalytics.googleapis.com/v2/reports?${params}`, accessToken)).rows || [];
    if (process.env.DEBUG_MONETIZATION) console.log('[monetizacion]', destinationId, days, JSON.stringify(rows));
    return Object.fromEntries(rows.map(([type, views, minutes]) => [String(type).toLowerCase().replace(/[^a-z]/g, ''), { views, minutes }]));
  };
  const last90 = await byType(90);
  const last365 = await byType(365);
  const last28 = await byType(28);
  // Horas validas: videos largos y directos (los Shorts no cuentan).
  const watchHours = Math.round(['videoondemand', 'livestream'].reduce((sum, type) => sum + (last365[type]?.minutes || 0), 0) / 60);
  let uploads90 = 0;
  const uploads = await googleGet(`https://www.googleapis.com/youtube/v3/playlistItems?part=contentDetails&maxResults=50&playlistId=${channel.contentDetails.relatedPlaylists.uploads}`, accessToken);
  for (const item of uploads.items || []) if (Date.now() - Date.parse(item.contentDetails.videoPublishedAt) <= 90 * 86_400_000) uploads90 += 1;
  let revenue28 = null;
  let revenueError = null;
  try {
    const params = new URLSearchParams({ ids: 'channel==MINE', startDate: dateDaysAgo(28), endDate: dateDaysAgo(0), metrics: 'estimatedRevenue' });
    revenue28 = (await googleGet(`https://youtubeanalytics.googleapis.com/v2/reports?${params}`, accessToken)).rows?.[0]?.[0] ?? 0;
  } catch (error) {
    revenueError = /403|insufficient|forbidden/i.test(error.message) ? 'sin permiso de ingresos (se activa al reconectar el canal cuando esté monetizado)' : error.message;
  }
  return {
    platform: 'youtube',
    destinationId,
    name: channel.snippet?.title || channelKey,
    subs: Number(channel.statistics?.subscriberCount || 0),
    shortsViews90: last90.shorts?.views || 0,
    views28: Object.values(last28).reduce((sum, row) => sum + row.views, 0),
    watchHours,
    uploads90: uploads90 >= 50 ? '50+' : uploads90,
    revenue28,
    revenueError,
  };
}

async function facebookMonetizationStats(pageKey, pageId) {
  const response = await fetch(`${facebookRewardsBaseUrl}/internal/contentcreator/facebook-metrics?pageId=${encodeURIComponent(pageId)}`, {
    headers: { 'x-internal-token': internalToken },
    signal: AbortSignal.timeout(60_000),
  });
  const payload = await response.json();
  if (!payload.ok) throw new Error(payload.error || 'facebook-metrics fallo');
  const manual = readJson(monetizationPath, {}).manual?.[pageKey] || null;
  const unique = payload.insights?.page_total_media_view_unique ?? null;
  const earnings = Array.isArray(payload.insights?.content_monetization_earnings)
    ? payload.insights.content_monetization_earnings.reduce((sum, item) => sum + (item.value?.microAmount != null ? Number(item.value.microAmount) / 1e6 : Number(item.value?.amount ?? item.value ?? 0)), 0) : null;
  return {
    platform: 'facebook',
    pageKey,
    name: payload.name,
    category: payload.category,
    followers: payload.followers,
    reels28: payload.reels28,
    uniqueViewers28: unique ?? manual?.uniqueViewers28 ?? null,
    uniqueSource: unique != null ? 'api' : manual?.uniqueViewers28 != null ? `manual (${manual.date})` : null,
    earnings: earnings || manual?.earnings || null,
    insightsMissing: unique == null,
  };
}

async function monetizationDashboard({ force = false } = {}) {
  const stored = readJson(monetizationPath, {});
  if (!force && stored.current && Date.now() - Date.parse(stored.current.updated_at) < 3 * 3600_000) return { ...stored.current, goals: monetizationGoals, history: stored.history || [] };
  const channels = [];
  for (const destinationId of Object.keys(destinationChannelKeys)) {
    try { channels.push(await youtubeMonetizationStats(destinationId)); } catch (error) { channels.push({ platform: 'youtube', destinationId, error: error.message }); }
  }
  for (const [pageKey, pageId] of [['esferaclick', esferaPageId('esferaclick')], ['religioso', esferaPageId('religioso')]]) {
    if (!pageId) continue;
    try { channels.push(await facebookMonetizationStats(pageKey, pageId)); } catch (error) { channels.push({ platform: 'facebook', pageKey, error: error.message }); }
  }
  const current = { updated_at: new Date().toISOString(), channels };
  const latest = readJson(monetizationPath, {});
  const history = (latest.history || []).filter((row) => row.date !== localDateKey());
  history.push({
    date: localDateKey(),
    values: Object.fromEntries(channels.filter((item) => !item.error).map((item) => [item.destinationId || `fb-${item.pageKey}`, item.platform === 'youtube'
      ? { subs: item.subs, shortsViews90: item.shortsViews90, watchHours: item.watchHours }
      : { followers: item.followers, reelViews28: item.reels28?.views, uniqueViewers28: item.uniqueViewers28 }])),
  });
  writeJson(monetizationPath, { ...latest, current, history: history.slice(-400) });
  return { ...current, goals: monetizationGoals, history: history.slice(-400) };
}

// ---------- Estadisticas de EsferaClick: GET /api/stats/esferaclick (clave, sesion del Studio o token interno) ----------
const statsKeyPath = path.join(dataDir, 'stats-key.json');
const esferaStatsGoal = 150_000;
let esferaStatsCache = null;

function statsKey() {
  if (process.env.STATS_KEY) return process.env.STATS_KEY;
  const stored = readJson(statsKeyPath, {});
  if (stored.key) return stored.key;
  const key = crypto.randomBytes(18).toString('base64url');
  writeJson(statsKeyPath, { key, created_at: new Date().toISOString() });
  return key;
}

function statsAuthorized(req, url) {
  const given = String(url.searchParams.get('key') || req.headers['x-stats-key'] || '');
  const expected = statsKey();
  if (given && given.length === expected.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected))) return true;
  if (internalToken && req.headers['x-internal-token'] === internalToken) return true;
  return studioAuthorized(req);
}

function localAlofokeClipStats() {
  const dir = path.join(dataDir, 'generated-videos');
  const today = localDateKey();
  const weekAgo = localDateKey(Date.now() - 6 * 86_400_000);
  const out = { today: { created: 0, published: 0 }, last7: { created: 0, published: 0 } };
  for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    const meta = readJson(path.join(dir, name, 'metadata.json'), null);
    if (!meta || !String(meta.destinationId || '').includes('alofoke') || meta.test) continue;
    const created = meta.created_at ? localDateKey(Date.parse(meta.created_at)) : null;
    const published = meta.published_at ? localDateKey(Date.parse(meta.published_at)) : null;
    if (created === today) out.today.created += 1;
    if (created && created >= weekAgo) out.last7.created += 1;
    if (published === today) out.today.published += 1;
    if (published && published >= weekAgo) out.last7.published += 1;
  }
  return out;
}

async function esferaStats({ force = false, days = 28 } = {}) {
  if (!force && esferaStatsCache && esferaStatsCache.days === days && Date.now() - esferaStatsCache.at < 15 * 60_000) return esferaStatsCache.data;
  const pageId = esferaPageId('esferaclick');
  if (!pageId) throw new Error('EsferaClick no tiene pageId configurado.');
  const response = await fetch(`${facebookRewardsBaseUrl}/internal/contentcreator/facebook-stats?pageId=${encodeURIComponent(pageId)}&days=${days}`, {
    headers: { 'x-internal-token': internalToken },
    signal: AbortSignal.timeout(90_000),
  });
  const fb = await response.json().catch(() => ({}));
  if (!response.ok || !fb.ok) throw new Error(fb.error || `facebook-stats HTTP ${response.status}`);

  const unique28 = fb.totals28?.page_total_media_view_unique ?? null;
  const today = localDateKey();
  // El dia de hoy esta incompleto: el ritmo usa solo dias cerrados.
  const closed = fb.daily.filter((row) => row.date < today);
  const last7 = closed.slice(-7);
  const prev7 = closed.slice(-14, -7);
  const avg = (rows, key) => (rows.length ? Math.round(rows.reduce((sum, row) => sum + (row[key] || 0), 0) / rows.length) : null);
  const avgUnique7 = avg(last7, 'page_total_media_view_unique');
  const avgUniquePrev7 = avg(prev7, 'page_total_media_view_unique');
  const neededPerDay = Math.ceil(esferaStatsGoal / 28);
  const reels = [...(fb.reels || [])];
  const weekAgoIso = new Date(Date.now() - 7 * 86_400_000).toISOString();
  const reels7 = reels.filter((reel) => reel.created_time >= weekAgoIso);
  const sumViews = (rows) => rows.reduce((sum, reel) => sum + (reel.views || 0), 0);
  const split = (rows) => {
    const alofoke = rows.filter((reel) => reel.alofoke);
    const other = rows.filter((reel) => !reel.alofoke);
    return {
      alofoke: { reels: alofoke.length, views: sumViews(alofoke), avgViews: alofoke.length ? Math.round(sumViews(alofoke) / alofoke.length) : 0 },
      otros: { reels: other.length, views: sumViews(other), avgViews: other.length ? Math.round(sumViews(other) / other.length) : 0 },
    };
  };
  const postsToday = readJson(esferaPostsPath, {}).days?.[today] || {};
  const history = (readJson(monetizationPath, {}).history || [])
    .filter((row) => row.values?.['fb-esferaclick'])
    .slice(-30)
    .map((row) => ({ date: row.date, ...row.values['fb-esferaclick'] }));

  const data = {
    ok: true,
    updated_at: new Date().toISOString(),
    page: { name: fb.name, pageId, followers: fb.followers, category: fb.category, link: fb.link },
    meta150k: {
      goal: esferaStatsGoal,
      uniqueViewers28: unique28,
      percent: unique28 != null ? Math.round((unique28 / esferaStatsGoal) * 1000) / 10 : null,
      missing: unique28 != null ? Math.max(0, esferaStatsGoal - unique28) : null,
      neededPerDay,
      avgUniquePerDay7: avgUnique7,
      avgUniquePerDayPrev7: avgUniquePrev7,
      trend: avgUnique7 != null && avgUniquePrev7 ? `${avgUnique7 >= avgUniquePrev7 ? '+' : ''}${Math.round(((avgUnique7 - avgUniquePrev7) / avgUniquePrev7) * 100)}%` : null,
      note: 'Sumar personas por dia sobreestima las de 28 dias (la misma persona cuenta varios dias). El alcance real empezo el 2026-12-11 (app de Meta en modo Publicada).',
    },
    totals28: { ...fb.totals28, reels: reels.length, reelViews: sumViews(reels) },
    reels7d: { count: reels7.length, views: sumViews(reels7), ...split(reels7) },
    topReels7d: [...reels7].sort((a, b) => b.views - a.views).slice(0, 5),
    latestReels: reels.slice(0, 8),
    daily: fb.daily.map((row) => ({
      date: row.date,
      partial: row.date >= today,
      uniqueViewers: row.page_total_media_view_unique ?? null,
      views: row.page_media_view ?? null,
      videoViews: row.page_video_views ?? null,
      engagement: row.page_post_engagements ?? null,
      follows: row.page_daily_follows_unique ?? null,
      unfollows: row.page_daily_unfollows_unique ?? null,
    })),
    contentcreator: {
      alofokeClips: localAlofokeClipStats(),
      photoPostsToday: Object.entries(postsToday).flatMap(([slot, value]) => (Array.isArray(value) ? value.map((item, index) => [`${slot}-${index + 1}`, item]) : [[slot, value]]))
        .map(([slot, value]) => ({ slot, ok: Boolean(value?.ok || value?.id), skipped: Boolean(value?.skipped), scheduled_for: value?.scheduled_for || null, reason: value?.reason || value?.error || null })),
    },
    history,
    errors: fb.errors || {},
  };
  esferaStatsCache = { at: Date.now(), days, data };
  return data;
}

function esferaStatsText(stats) {
  const n = (value) => (value == null ? '—' : Number(value).toLocaleString('es-DO'));
  const m = stats.meta150k;
  const lines = [
    `📊 ${stats.page.name} — ${new Date(stats.updated_at).toLocaleString('es-DO', { timeZone: 'America/Santo_Domingo' })}`,
    `Seguidores: ${n(stats.page.followers)}`,
    '',
    `Meta monetización: ${n(m.uniqueViewers28)} / ${n(m.goal)} personas en 28 días (${m.percent ?? '—'} %)`,
    `Faltan: ${n(m.missing)} · hacen falta ~${n(m.neededPerDay)} personas/día`,
    `Ritmo últimos 7 días: ${n(m.avgUniquePerDay7)}/día${m.trend ? ` (${m.trend} vs semana anterior)` : ''}`,
    '',
    `Reels 7 días: ${stats.reels7d.count} · ${n(stats.reels7d.views)} vistas`,
    `  Alofoke: ${stats.reels7d.alofoke.reels} reels, media ${n(stats.reels7d.alofoke.avgViews)}`,
    `  Otros: ${stats.reels7d.otros.reels} reels, media ${n(stats.reels7d.otros.avgViews)}`,
    `Clips Alofoke hoy: ${stats.contentcreator.alofokeClips.today.created} creados, ${stats.contentcreator.alofokeClips.today.published} publicados`,
    '',
    'Top Reels 7 días:',
    ...stats.topReels7d.map((reel, index) => `${index + 1}. ${n(reel.views)} — ${reel.title.slice(0, 70)}`),
    '',
    'Últimos días (personas · vistas · interacciones · nuevos seguidores):',
    ...stats.daily.slice(-7).map((row) => `${row.date}${row.partial ? '*' : ' '} ${n(row.uniqueViewers)} · ${n(row.views)} · ${n(row.engagement)} · +${n(row.follows)}`),
    '* día en curso',
  ];
  return lines.join('\n');
}

function saveMonetizationManual(body) {
  const stored = readJson(monetizationPath, {});
  const pageKey = ['esferaclick', 'religioso'].includes(body.pageKey) ? body.pageKey : null;
  if (!pageKey) throw new Error('Página no válida.');
  const number = (value) => (value === '' || value == null ? null : Math.max(0, Number(String(value).replace(/[^\d.]/g, '')) || 0));
  stored.manual = { ...(stored.manual || {}), [pageKey]: { uniqueViewers28: number(body.uniqueViewers28), earnings: number(body.earnings), date: localDateKey() } };
  if (stored.current) stored.current.updated_at = new Date(0).toISOString(); // fuerza recalculo
  writeJson(monetizationPath, stored);
  return { ok: true };
}

// ---------- Posts de foto diarios de EsferaClick: LIDOM + "La pregunta del dia" (tools/esfera-posts.js) ----------
const esferaPostsPath = path.join(dataDir, 'esfera-posts.json');
const esferaDefaults = { enabled: true, results: '08:30', preview: '16:30', questions: ['11:00', '20:00'], truco: '14:00', versiculo: '06:30', oracion: '21:30', sabias: ['12:30', '18:30'] };
let esferaRunning = false;

function esferaSettings() {
  return { ...esferaDefaults, ...(studioSettings().esferaPosts || {}) };
}

async function publishFacebookPhoto({ pageId, imageUrl, caption, scheduledPublishTime = null, aiGenerated = false }) {
  const response = await fetch(`${facebookRewardsBaseUrl}/internal/contentcreator/facebook-photo`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-internal-token': internalToken },
    body: JSON.stringify({ pageId, imageUrl, caption, scheduledPublishTime, aiGenerated }),
    signal: AbortSignal.timeout(2 * 60_000),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.ok === false) throw new Error(payload.error || `Facebook foto HTTP ${response.status}`);
  return payload;
}

function esferaQuestionThemes(dateKey) {
  const [, month, day] = dateKey.split('-').map(Number);
  const christmas = (month === 12 && day >= 1) || (month === 1 && day <= 6);
  const first = christmas ? 'navidad' : 'dominicana';
  const second = dateKey <= (alofokeSettings().until || '2027-01-02') ? 'alofoke' : (day % 2 ? 'novelas' : 'pelota');
  return [first, second];
}

function esferaAlofokeContext() {
  const dir = path.join(dataDir, 'generated-videos');
  const titles = [];
  for (const name of fs.existsSync(dir) ? fs.readdirSync(dir).filter((item) => /alofoke-\d+$/.test(item)).sort().slice(-10) : []) {
    const metadata = readJson(path.join(dir, name, 'metadata.json'), null);
    if (metadata?.title) titles.push(`- Momento reciente: ${metadata.title}`);
  }
  const participants = String(alofokeSettings().participants || '').trim();
  return [participants ? `Participantes de La Casa de Alofoke 3: ${participants}` : '', ...titles].filter(Boolean).join('\n');
}

// Slots de posts de foto. static: no depende de datos del dia, asi que se programa tambien la noche anterior
// (sale aunque el PC este apagado en la manana). pageKey: esferaclick o religioso (pagina Vida con Dios).
function esferaSlots(settings) {
  return [
    { key: 'lidom-resultados', time: settings.results, pageKey: 'esferaclick' },
    { key: 'lidom-hoy', time: settings.preview, pageKey: 'esferaclick' },
    ...settings.questions.map((time, index) => ({ key: `pregunta-${index + 1}`, time, index, pageKey: 'esferaclick', static: true })),
    ...(settings.truco ? [{ key: 'truco', time: settings.truco, pageKey: 'esferaclick', static: true }] : []),
    ...(settings.sabias || []).map((time, index) => ({ key: `sabias-${index + 1}`, time, index, pageKey: 'esferaclick', static: true })),
    ...(settings.versiculo ? [{ key: 'vida-versiculo', time: settings.versiculo, pageKey: 'religioso', static: true }] : []),
    ...(settings.oracion ? [{ key: 'vida-oracion', time: settings.oracion, pageKey: 'religioso', static: true }] : []),
  ].filter((slot) => slot.time);
}

function esferaPageId(pageKey) {
  if (pageKey === 'esferaclick') return facebookDestinations.esferaclick?.pageId || null;
  return studioSettings().facebookPages?.religioso || facebookDestinations.religioso?.pageId || null;
}

async function esferaPostsTick({ force = false } = {}) {
  const settings = esferaSettings();
  if ((!settings.enabled && !force) || esferaRunning || !facebookPublishingEnabled) return null;
  const esfera = require('/app/tools/esfera-posts.js');
  esferaRunning = true;
  const state = readJson(esferaPostsPath, { days: {}, questions: [] });
  const today = localDateKey();
  const save = () => {
    for (const key of Object.keys(state.days)) if (key < localDateKey(Date.now() - 30 * 86_400_000)) delete state.days[key];
    state.questions = (state.questions || []).slice(-80);
    writeJson(esferaPostsPath, state);
  };
  const slots = esferaSlots(settings);
  // Desde las 20:00 se adelantan los posts fijos de manana.
  const dates = [today, ...(localHour() >= 20 ? [localDateKey(Date.now() + 86_400_000)] : [])];
  const done = [];
  try {
    for (const dateKey of dates) {
      const day = state.days[dateKey] || (state.days[dateKey] = {});
      const previous = localDateKey(Date.parse(`${dateKey}T12:00:00${localUtcOffset}`) - 86_400_000);
      for (const slot of slots) {
        if (dateKey !== today && !slot.static) continue;
        if (day[slot.key]?.ok || day[slot.key]?.skipped) continue;
        const pageId = esferaPageId(slot.pageKey);
        if (!pageId) continue;
        const at = Date.parse(`${dateKey}T${slot.time}:00${localUtcOffset}`);
        if (Date.now() > at + 3 * 3600_000) { day[slot.key] = { skipped: true, reason: 'PC apagado a esa hora' }; continue; }
        const scheduledPublishTime = at - Date.now() > 15 * 60_000 ? Math.floor(at / 1000) : null;
        const imageName = `esfera-${dateKey}-${slot.key}.png`;
        const imagePath = path.join(dataDir, 'generated-post-images', imageName);
        fs.mkdirSync(path.dirname(imagePath), { recursive: true });
        let caption = '';
        let label = '';
        let aiGenerated = false;
        try {
          if (slot.key === 'lidom-resultados') {
            const games = await esfera.lidomGames(previous);
            if (!games.length) { day[slot.key] = { skipped: true, reason: 'sin juegos anoche' }; continue; }
            if (games.some((game) => !game.final && !game.postponed)) continue; // aun no terminan: se reintenta
            if (!games.some((game) => game.final)) { day[slot.key] = { skipped: true, reason: 'juegos pospuestos' }; continue; }
            const standings = games.every((game) => game.regular) ? await esfera.lidomStandings(previous) : null;
            esfera.resultsCard(previous, games.filter((game) => game.final), standings, imagePath);
            caption = esfera.resultsCaption(previous, games, standings);
            label = 'Resultados LIDOM';
          } else if (slot.key === 'lidom-hoy') {
            const games = (await esfera.lidomGames(dateKey)).filter((game) => !game.final && !game.postponed);
            if (!games.length) { day[slot.key] = { skipped: true, reason: 'hoy no hay juegos' }; continue; }
            const standings = games.every((game) => game.regular) ? await esfera.lidomStandings(dateKey) : null;
            esfera.previewCard(dateKey, games, standings, imagePath);
            caption = esfera.previewCaption(dateKey, games);
            label = 'Hoy hay pelota';
          } else if (slot.key === 'truco') {
            const truco = day.trucoTitle
              ? JSON.parse(fs.readFileSync('/app/tools/trucos-abuela.json', 'utf8')).find((item) => item.title === day.trucoTitle)
              : esfera.nextTruco(state.trucos || []);
            day.trucoTitle = truco.title;
            esfera.trucoCard(truco, imagePath);
            caption = esfera.trucoCaption(truco, Number(dateKey.slice(8)));
            label = `Truco de la abuela: ${truco.title}`;
          } else if (slot.key.startsWith('sabias')) {
            const bank = esfera.loadSabias(dataDir);
            const taken = [...(state.sabias || []), ...Object.keys(day).filter((key) => key.startsWith('sabias') && key !== slot.key).map((key) => day[key]?.sabiasId)];
            const item = day[slot.key]?.sabiasId ? bank.find((other) => other.id === day[slot.key].sabiasId) : esfera.nextSabias(taken.filter(Boolean), dataDir);
            if (!item) { day[slot.key] = { skipped: true, reason: 'no hay datos con ilustración aprobada' }; continue; }
            day[slot.key] = { ...(day[slot.key] || {}), sabiasId: item.id };
            esfera.sabiasCard(item, esfera.sabiasImagePath(item, dataDir), imagePath);
            caption = esfera.sabiasCaption(item);
            label = `¿Sabías que? ${item.title}`;
            aiGenerated = true;
          } else if (slot.key === 'vida-versiculo') {
            const verse = esfera.verseFor(dateKey, state.verses || []);
            esfera.versiculoCard(verse, imagePath, Number(dateKey.slice(8)));
            caption = esfera.versiculoCaption(verse, Number(dateKey.slice(8)));
            label = `Versículo: ${verse.ref}`;
            day.verseRef = verse.ref;
          } else if (slot.key === 'vida-oracion') {
            const prayer = esfera.prayerFor(dateKey, state.prayers || []);
            esfera.oracionCard(prayer, imagePath);
            caption = esfera.oracionCaption(prayer, Number(dateKey.slice(8)));
            label = 'Oración de la noche';
            day.prayerKey = prayer.slice(0, 40);
          } else {
            if (!day.questions) {
              if (activeVideoJob || alofokeRunning) continue; // la GPU esta ocupada: se reintenta en 15 min
              const themes = esferaQuestionThemes(dateKey);
              const items = await esfera.generateQuestions({
                ollamaBaseUrl, model: ollamaScriptModel, themes,
                context: themes.includes('alofoke') ? esferaAlofokeContext() : '',
                recent: state.questions || [],
              });
              const used = new Set();
              const chosen = themes.map((theme) => {
                const item = items.find((other) => other.theme === theme && !used.has(other)) || items.find((other) => !used.has(other));
                if (item) used.add(item);
                return item;
              });
              if (chosen.some((item) => !item)) throw new Error('la IA no dio preguntas validas');
              day.questions = chosen;
              save();
            }
            const item = day.questions[slot.index];
            esfera.questionCard(item.question, 'La pregunta del día', imagePath, Number(dateKey.slice(8)) * 2 + slot.index);
            caption = `${item.question}\n\n${item.caption}`;
            label = `Pregunta: ${item.question}`;
          }
          const result = await publishFacebookPhoto({ pageId, imageUrl: `${facebookVideoBaseUrl}/media/post-image/${imageName}`, caption, scheduledPublishTime, aiGenerated });
          day[slot.key] = { ok: true, id: result.response?.id || result.response?.post_id || null, page: slot.pageKey, scheduled_for: new Date(scheduledPublishTime ? at : Date.now()).toISOString(), label, ...(day[slot.key]?.sabiasId ? { sabiasId: day[slot.key].sabiasId, aiLabel: result.response?.aiLabel?.ok ?? null } : {}) };
          if (slot.key.startsWith('sabias')) state.sabias = [...(state.sabias || []), day[slot.key].sabiasId].slice(-200);
          if (slot.key === 'truco') state.trucos = [...(state.trucos || []), day.trucoTitle].slice(-200);
          if (slot.key === 'vida-versiculo') state.verses = [...(state.verses || []), day.verseRef].slice(-200);
          if (slot.key === 'vida-oracion') state.prayers = [...(state.prayers || []), day.prayerKey].slice(-200);
          if (slot.key.startsWith('pregunta')) state.questions = [...(state.questions || []), day.questions[slot.index].question];
          const page = slot.pageKey === 'esferaclick' ? 'EsferaClick' : 'Vida con Dios';
          done.push(`• ${dateKey === today ? '' : 'mañana '}${slot.time} ${page}: ${escapeHtml(label)}`);
        } catch (error) {
          day[slot.key] = { ...(day[slot.key] || {}), error: error.message, tries: (day[slot.key]?.tries || 0) + 1 };
          if (day[slot.key].tries >= 4) day[slot.key].skipped = true;
          console.warn(`[esfera] ${slot.key}: ${error.message}`);
        }
        save();
      }
    }
  } finally {
    esferaRunning = false;
  }
  if (done.length) {
    await notifyTelegram(`📸 <b>Posts de foto programados</b>\n${done.join('\n')}`).catch(() => {});
  }
  return state.days[today];
}

async function growthTick() {
  const state = readJson(growthStatePath, {});
  const weekday = new Date(`${localDateKey()}T12:00:00Z`).getUTCDay();
  const hour = localHour();
  if (runPendingAlofokeRequest()) return;
  if (hour >= 9) autoStartWeekIfNeeded();
  startAlofokeSlotIfDue();
  try { alofokeWatchdog(); } catch (error) { console.warn(`[alofoke] vigia: ${error.message}`); }
  await autoApproveAlofokeClips().catch((error) => console.warn(`[alofoke] ${error.message}`));
  if (hour >= 6) await esferaPostsTick().catch((error) => console.warn(`[esfera] ${error.message}`));
  // Registro diario del panel de monetizacion (tendencia).
  if (hour >= 7 && (readJson(monetizationPath, {}).history || []).at(-1)?.date !== localDateKey() && !activeVideoJob) {
    await monetizationDashboard({ force: true }).catch((error) => console.warn(`[monetizacion] ${error.message}`));
  }
  if (weekday === 1 && hour >= 8 && state.lastReportWeek !== localWeekKey()) {
    await sendWeeklyReport().catch((error) => console.warn(`[informe] ${error.message}`));
  }
  if (studioSettings().weeklyCompilation && weekday === 0 && hour >= 15 && state.lastCompilationWeek !== localWeekKey() && !activeVideoJob && !compilationRunning) {
    try {
      await buildWeeklyCompilation();
    } catch (error) {
      console.warn(`[compilado] ${error.message}`);
      writeJson(growthStatePath, { ...readJson(growthStatePath, {}), lastCompilationWeek: localWeekKey(), lastCompilationError: error.message });
    }
  }
}

function weekPlanView() {
  const plan = readWeekPlan();
  const today = localDateKey();
  const items = (plan?.items || [])
    .filter((item) => item.date >= localDateKey(Date.now() - 7 * 86_400_000))
    .map((item) => {
      const content = item.contentId ? findContentItem(item.contentId) : null;
      return {
        id: item.id,
        date: item.date,
        destinationId: item.destinationId,
        idea: item.idea,
        ideaKind: item.ideaKind || null,
        ideaBasedOn: item.ideaBasedOn || null,
        status: weekItemStatus(item),
        contentId: item.contentId,
        title: content?.title || null,
        publishAt: item.publishAt,
        error: item.error || null,
        platforms: (() => {
          const metadata = item.contentId ? generatedVideoForContentId(item.contentId)?.metadata : null;
          if (!metadata) return null;
          const state = (result) => (result?.ok ? 'ok' : result ? 'error' : 'pending');
          return {
            youtube: state(content?.publish_result?.youtube || metadata.scheduled_youtube),
            facebook: facebookPageFor(item.destinationId) ? state(content?.publish_result?.facebook || metadata.scheduled_facebook) : 'off',
            tiktok: item.destinationId === 'religioso' ? state(content?.publish_result?.tiktok || metadata.scheduled_tiktok) : 'off',
          };
        })(),
        youtubeUrl: content?.publish_result?.youtube?.url || generatedVideoForContentId(item.contentId)?.metadata?.scheduled_youtube?.url || null,
      };
    });
  return { today, publishTime: weekPublishTime, running: weekWorkerRunning, startDate: plan?.startDate || null, endDate: plan?.endDate || null, items };
}

async function facebookStudioStatus() {
  const pages = await facebookConnectedPages();
  const assigned = Object.fromEntries(weekDestinations.map((destinationId) => [destinationId, facebookPageFor(destinationId)?.pageId || '']));
  const names = weekDestinations.map((destinationId) => `${destinationId === 'religioso' ? 'Vida con Dios' : 'Peliculas'} → ${facebookPageFor(destinationId)?.pageName || 'sin pagina'}`).join(' · ');
  if (!facebookPublishingEnabled) return { status: 'disabled', message: 'Facebook esta deshabilitado (FACEBOOK_PUBLISHING_ENABLED=false).', pages, assigned };
  if (!pages.length) return { status: 'error', message: 'No pude leer las paginas conectadas en facebookrewards.', pages, assigned };
  return { status: 'ok', message: `Reels activos. ${names}. Cambialo en Ajustes.`, pages, assigned };
}

function studioJobView(job) {
  if (!job) return null;
  return {
    id: job.id,
    source: job.source,
    label: job.label,
    status: job.status,
    error: job.error || null,
    contentId: job.contentId || null,
    fileName: job.fileName || null,
    test: Boolean(job.test),
    startedAt: job.startedAt,
    finishedAt: job.finishedAt || null,
    logs: job.logs.slice(-120),
  };
}

function studioVideoView(metadata, extra = {}) {
  const slug = String(metadata.fileName || '').replace(/\.mp4$/, '');
  return {
    contentId: metadata.contentId || null,
    slug,
    fileName: metadata.fileName,
    title: metadata.title,
    hook: metadata.hook,
    idea: metadata.idea,
    destinationId: metadata.destinationId,
    script: metadata.script,
    scenes: (metadata.scenes || []).map((scene) => ({ narration: scene.narration, visual: scene.visual, start: scene.start, end: scene.end })),
    duration: metadata.duration,
    providers: metadata.ai_providers || { script: metadata.script_model },
    bibleReference: metadata.bible_reference || null,
    imageReviews: metadata.image_reviews || null,
    renderSeconds: metadata.render_seconds || null,
    styleVersion: metadata.style_version || 1,
    createdAt: metadata.created_at || null,
    ...extra,
  };
}

function studioState() {
  let destinations = [];
  try {
    destinations = buildMultiplatformPlan().destinations
      .filter((destination) => destination.youtubeChannelKey)
      .map((destination) => ({
        id: destination.id,
        label: displayBrandForDestination(destination),
        ideas: destination.videoIdeas.map((idea) => polishSpanishText(idea)),
      }));
  } catch (error) {
    destinations = [{ error: error.message }];
  }
  const items = readContentItems()
    .filter((item) => item.type === 'video')
    .slice(0, 60)
    .map((item) => {
      const generated = generatedVideoForContentId(item.contentId);
      const metadata = generated?.metadata || item;
      return studioVideoView(metadata, {
        contentId: item.contentId,
        kind: 'generated',
        status: item.status,
        available: Boolean(generated),
        youtubeUrl: item.publish_result?.youtube?.url || null,
        tiktokSent: Boolean(item.publish_result?.tiktok?.ok),
        tiktokCaption: tiktokCaptionFor({ ...metadata, title: item.title || metadata.title }),
        title: item.title || metadata.title,
        description: item.description || metadata.description,
        tags: youtubeTagsFor(metadata.destinationId),
        youtubeChannel: youtubeChannels[metadata.youtubeChannelKey]?.label || null,
        tiktokManual: metadata.destinationId === 'religioso',
        facebookPage: facebookPublishingEnabled ? facebookPageFor(metadata.destinationId)?.pageName || null : null,
        scheduledFor: weekItemForContent(item.contentId)?.publishAt || item.publish_result?.facebook?.scheduled_for || null,
        scheduledYoutube: Boolean(metadata.scheduled_youtube?.ok),
        publishError: item.last_publish_error ? (item.last_publish_error.youtube?.error || item.last_publish_error.facebook?.error || 'Fallo la publicacion') : null,
        reconnectUrl: item.last_publish_error?.youtube?.reconnect_url || null,
        createdAt: item.created_at,
        updatedAt: item.updated_at,
      });
    });
  const testDir = path.join(dataDir, 'test-videos');
  const tests = (fs.existsSync(testDir) ? fs.readdirSync(testDir) : [])
    .filter((name) => name.endsWith('.mp4'))
    .map((name) => {
      const metadata = readJson(path.join(testDir, name.replace(/\.mp4$/, ''), 'metadata.json'), { fileName: name });
      return studioVideoView({ ...metadata, fileName: name }, {
        kind: 'test',
        status: 'test',
        available: true,
        createdAt: fs.statSync(path.join(testDir, name)).mtime.toISOString(),
      });
    })
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return {
    ok: true,
    job: studioJobView(activeVideoJob || lastVideoJob),
    busy: Boolean(activeVideoJob),
    settings: studioSettings(),
    elevenLabs: elevenLabsWeekStatus(),
    destinations,
    items,
    tests,
    week: weekPlanView(),
    alofoke: { ...alofokeSettings(), ytdlp: fs.existsSync(ytDlpPath), running: alofokeRunning },
    system: studioSystemStatus(),
  };
}

async function studioVoiceModels() {
  try {
    const response = await fetch(`${localSpeechBaseUrl}/models?task=text-to-speech`, { signal: AbortSignal.timeout(5000) });
    const payload = await response.json();
    return (payload.data || [])
      .map((model) => model.id)
      .filter((id) => /piper-es_/.test(id))
      .map((id) => ({ id, voice: id.match(/piper-[a-z]{2}_[A-Z]{2}-([^-]+)-/)?.[1] || 'default' }));
  } catch {
    return [{ id: defaultLocalVoice.model, voice: defaultLocalVoice.voice }];
  }
}

async function saveStudioSettings(body) {
  const current = studioSettings();
  const clamp = (value, min, max, fallback) => {
    const number = Number(value);
    return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
  };
  const next = {
    scriptProvider: ['openai', 'local'].includes(body.scriptProvider) ? body.scriptProvider : current.scriptProvider,
    voiceModel: current.voiceModel,
    voiceName: current.voiceName,
    weeklyCompilation: typeof body.weeklyCompilation === 'boolean' ? body.weeklyCompilation : Boolean(current.weeklyCompilation),
    autoWeek: typeof body.autoWeek === 'boolean' ? body.autoWeek : current.autoWeek !== false,
    alofoke: alofokeSettings(),
    voiceSpeed: {
      religioso: clamp(body.voiceSpeed?.religioso, 0.75, 1.2, current.voiceSpeed.religioso),
      fanspeliculas: clamp(body.voiceSpeed?.fanspeliculas, 0.75, 1.2, current.voiceSpeed.fanspeliculas),
    },
    voiceNatural: body.voiceNatural === undefined ? current.voiceNatural : Boolean(body.voiceNatural),
    sentencePause: clamp(body.sentencePause, 0, 0.6, current.sentencePause),
    scenePause: clamp(body.scenePause, 0.2, 1, current.scenePause),
    cinematicLook: body.cinematicLook === undefined ? current.cinematicLook : Boolean(body.cinematicLook),
    realClips: body.realClips === undefined ? current.realClips : Boolean(body.realClips),
    realPhotos: body.realPhotos === undefined ? current.realPhotos !== false : Boolean(body.realPhotos),
    facebookPages: { ...current.facebookPages },
    elevenLabs: {
      enabled: body.elevenLabs?.enabled === undefined ? current.elevenLabs.enabled : Boolean(body.elevenLabs.enabled),
      perWeek: Math.round(clamp(body.elevenLabs?.perWeek, 0, 14, current.elevenLabs.perWeek)),
      destinations: Array.isArray(body.elevenLabs?.destinations)
        ? body.elevenLabs.destinations.filter((id) => ['religioso', 'fanspeliculas'].includes(id))
        : current.elevenLabs.destinations,
    },
    videoFormat: Object.fromEntries(['religioso', 'fanspeliculas'].map((id) => {
      const value = body.videoFormat?.[id] ?? current.videoFormat?.[id];
      return [id, value === 'clasico' ? 'clasico' : 'corto'];
    })),
  };
  if (body.facebookPages && typeof body.facebookPages === 'object') {
    const connected = new Set((await facebookConnectedPages()).map((page) => page.pageId));
    for (const destinationId of ['religioso', 'fanspeliculas']) {
      const pageId = String(body.facebookPages[destinationId] ?? next.facebookPages[destinationId] ?? '');
      if (pageId && !connected.has(pageId)) throw new Error('Esa pagina de Facebook no esta conectada en facebookrewards.');
      next.facebookPages[destinationId] = pageId;
    }
  }
  if (body.voiceModel) {
    const model = (await studioVoiceModels()).find((candidate) => candidate.id === body.voiceModel);
    if (!model) throw new Error('Esa voz no esta instalada en speaches.');
    next.voiceModel = model.id;
    next.voiceName = model.voice;
  }
  writeJson(studioSettingsPath, next);
  fs.chmodSync(studioSettingsPath, 0o600);
  return studioSettings();
}

async function studioVoiceSample(body) {
  const text = String(body.text || '').replace(/\s+/g, ' ').trim().slice(0, 600);
  if (text.length < 3) throw new Error('Escribe un texto para probar la voz.');
  const destinationId = body.destinationId === 'fanspeliculas' ? 'fanspeliculas' : 'religioso';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voz-'));
  try {
    const wavPath = path.join(dir, 'sample.wav');
    const mp3Path = path.join(dir, 'sample.mp3');
    await synthesizeSpeechFile(text, destinationId, wavPath, { tailPause: 0.2 });
    await runCommand('ffmpeg', ['-y', '-v', 'error', '-i', wavPath, '-af', 'loudnorm=I=-16:TP=-1.5', '-c:a', 'libmp3lame', '-b:a', '128k', mp3Path]);
    return fs.readFileSync(mp3Path);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function studioStartGeneration(body) {
  if (activeVideoJob) {
    const error = new Error(`Ya se esta generando un video (${activeVideoJob.label}). Espera a que termine.`);
    error.status = 409;
    throw error;
  }
  const destinationId = body.destinationId === 'fanspeliculas' ? 'fanspeliculas' : 'religioso';
  const ideaIndex = Math.max(0, Math.min(2, Number(body.ideaIndex) || 0));
  const command = `GENERAR VIDEO ${destinationId === 'religioso' ? 'RELIGIOSO' : 'PELICULAS'} ${ideaIndex + 1}`;
  const customIdea = String(body.customIdea || '').trim() || null;
  const parsed = parseVideoCommand(command);
  if (customIdea) applyCustomIdea(parsed, customIdea);
  if (body.mode === 'test') {
    runVideoJob('Studio (prueba)', `${destinationId}: ${parsed.idea}`, () => renderAutomatedVideo({ ...parsed, generationVersion: 1, test: true }))
      .catch((error) => console.warn(`[studio] prueba fallida: ${error.message}`));
    return { ok: true, started: true, idea: parsed.idea };
  }
  const existing = pendingPreviewForContentKey(destinationId, parsed.contentKey);
  if (existing) {
    return { ok: true, started: false, contentId: existing.metadata?.contentId, message: 'Esta idea ya tiene un preview pendiente; apruebalo o rechazalo primero.' };
  }
  produceAndPublishVideo(command, { source: 'Studio', customIdea })
    .catch((error) => console.warn(`[studio] generacion fallida: ${error.message}`));
  return { ok: true, started: true, idea: parsed.idea };
}

// Estado real de cada canal: se intenta renovar el permiso para detectar si vencio.
async function studioChannels() {
  const destinationsByChannel = {};
  try {
    for (const destination of buildMultiplatformPlan().destinations) {
      if (!destination.youtubeChannelKey) continue;
      (destinationsByChannel[destination.youtubeChannelKey] ||= []).push(displayBrandForDestination(destination));
    }
  } catch {}
  const youtube = [];
  for (const [key, config] of Object.entries(youtubeChannels)) {
    const tokenFile = youtubeTokenPathForChannel(key);
    const stored = readJson(tokenFile, null) || (config.legacyTokenPath ? readJson(config.legacyTokenPath, null) : null);
    const channel = {
      key,
      label: config.label,
      destinations: destinationsByChannel[key] || [],
      connectUrl: `/youtube/start?channel=${key}`,
      connected: false,
      status: 'disconnected',
      message: 'Sin conectar.',
      // Google entrega refresh_token_expires_in solo cuando la app OAuth esta en modo "Testing" (caduca en 7 dias).
      testingMode: Boolean(stored?.refresh_token_expires_in),
      connectedAt: stored?.connected_at || null,
    };
    if (stored?.refresh_token) {
      try {
        const token = await refreshAccessToken(stored, fs.existsSync(tokenFile) ? tokenFile : config.legacyTokenPath);
        requireYouTubeUploadScope(token);
        Object.assign(channel, { connected: true, status: 'ok', message: 'Conectado y con permiso para subir videos.' });
      } catch (error) {
        Object.assign(channel, {
          status: error.code === 'YOUTUBE_RECONNECT_REQUIRED' ? 'expired' : 'error',
          message: error.message,
        });
      }
    }
    youtube.push(channel);
  }
  return {
    youtube,
    tiktok: await tiktokStudioStatus(),
    facebook: await facebookStudioStatus(),
  };
}

function studioMediaFile(kind, name) {
  if (!/^[a-z0-9-]+(\.mp4|\/scene-\d{1,2}\.png)$/.test(String(name || ''))) return null;
  const base = path.join(dataDir, kind === 'test' ? 'test-videos' : 'generated-videos');
  const file = path.normalize(path.join(base, name));
  return file.startsWith(base) && fs.existsSync(file) ? file : null;
}

function sendFileWithRange(req, res, file, type) {
  const { size } = fs.statSync(file);
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
  const headers = { 'content-type': type, 'accept-ranges': 'bytes', 'cache-control': 'private, max-age=3600' };
  if (match && (match[1] || match[2])) {
    let start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
    let end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
    if (start > end || start >= size) {
      res.writeHead(416, { 'content-range': `bytes */${size}` });
      return res.end();
    }
    res.writeHead(206, { ...headers, 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': end - start + 1 });
    return fs.createReadStream(file, { start, end }).pipe(res);
  }
  res.writeHead(200, { ...headers, 'content-length': size });
  return fs.createReadStream(file).pipe(res);
}

// ---------- "¿Sabias que...?" en el Studio: banco, ilustraciones, aprobacion y horarios ----------
const sabiasDir = path.join(dataDir, 'sabias-img');
const sabiasApprovedPath = path.join(sabiasDir, 'approved.json');
const sabiasTags = ['dominicana', 'historia', 'cultura', 'naturaleza', 'pelota', 'ciencia'];
const sabiasRegenQueue = [];
const sabiasRegenErrors = {};
let sabiasRegenRunning = null;

function sabiasModule() {
  return require('/app/tools/esfera-posts.js');
}

function setSabiasApproved(id, approved) {
  const list = new Set(readJson(sabiasApprovedPath, []));
  if (approved) list.add(id); else list.delete(id);
  fs.mkdirSync(sabiasDir, { recursive: true });
  writeJson(sabiasApprovedPath, [...list]);
}

function sabiasStudioState() {
  const esfera = sabiasModule();
  const bank = esfera.loadSabias(dataDir);
  const approved = new Set(readJson(sabiasApprovedPath, []));
  const state = readJson(esferaPostsPath, { days: {} });
  const usedList = state.sabias || [];
  const history = [];
  for (const [date, day] of Object.entries(state.days || {})) {
    for (const [slot, value] of Object.entries(day || {})) if (slot.startsWith('sabias')) history.push({ date, slot, ...value });
  }
  history.sort((a, b) => `${b.date}${b.slot}`.localeCompare(`${a.date}${a.slot}`));
  const items = bank.map((item) => {
    const file = esfera.sabiasImagePath(item, dataDir);
    const hasImage = fs.existsSync(file);
    return {
      ...item,
      hasImage,
      imageVersion: hasImage ? Math.round(fs.statSync(file).mtimeMs) : 0,
      approved: approved.has(item.id),
      usedCount: usedList.filter((id) => id === item.id).length,
      regenerating: sabiasRegenRunning === item.id || sabiasRegenQueue.includes(item.id),
      regenError: sabiasRegenErrors[item.id] || null,
    };
  });
  const ready = items.filter((item) => item.approved && item.hasImage);
  const upcoming = [...ready.filter((item) => !usedList.includes(item.id)), ...ready.filter((item) => usedList.includes(item.id))].map((item) => item.id);
  const settings = esferaSettings();
  return { ok: true, settings: { times: settings.sabias || [], enabled: settings.enabled !== false }, items, history: history.slice(0, 40), readyCount: ready.length, upcoming, tags: sabiasTags };
}

async function sabiasRegenWorker() {
  if (sabiasRegenRunning) return;
  while (sabiasRegenQueue.length) {
    const id = sabiasRegenQueue.shift();
    sabiasRegenRunning = id;
    try {
      const esfera = sabiasModule();
      const item = esfera.loadSabias(dataDir).find((other) => other.id === id);
      if (!item) continue;
      let buffer;
      // Si la GPU esta ocupada con un video, sdcpp falla: se espera y se reintenta.
      for (let attempt = 1; ; attempt += 1) {
        try { buffer = await requestLocalImage(item.prompt, '1024x1024'); break; } catch (error) {
          if (attempt >= 8) throw error;
          await sleep(60_000);
        }
      }
      fs.mkdirSync(sabiasDir, { recursive: true });
      fs.writeFileSync(esfera.sabiasImagePath(item, dataDir), buffer);
      setSabiasApproved(id, false);
      delete sabiasRegenErrors[id];
    } catch (error) {
      sabiasRegenErrors[id] = error.message.split('\n')[0].slice(0, 200);
      console.warn(`[sabias] ${id}: ${sabiasRegenErrors[id]}`);
    }
  }
  sabiasRegenRunning = null;
}

function sabiasQueueRegen(id) {
  if (sabiasRegenRunning !== id && !sabiasRegenQueue.includes(id)) sabiasRegenQueue.push(id);
  sabiasRegenWorker().catch(() => {});
}

function sabiasSlug(text) {
  return String(text).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'dato';
}

function sabiasSave(body) {
  const esfera = sabiasModule();
  const bank = esfera.loadSabias(dataDir);
  const title = String(body.title || '').trim();
  const caption = String(body.caption || '').replace(/\r/g, '').trim();
  const prompt = String(body.prompt || '').trim();
  const tag = sabiasTags.includes(body.tag) ? body.tag : 'dominicana';
  if (title.length < 10 || title.length > 120) throw new Error('El título debe tener entre 10 y 120 caracteres.');
  if (caption.length < 40 || caption.length > 2000) throw new Error('El texto debe tener entre 40 y 2.000 caracteres.');
  if (prompt.length < 10 || prompt.length > 600) throw new Error('La descripción de la imagen debe tener entre 10 y 600 caracteres.');
  let item = body.id ? bank.find((other) => other.id === body.id) : null;
  const isNew = !item;
  if (isNew) {
    let id = sabiasSlug(title);
    while (bank.some((other) => other.id === id)) id = `${id}-${Math.floor(Math.random() * 90 + 10)}`;
    item = { id };
    bank.push(item);
  }
  const promptChanged = item.prompt !== prompt;
  Object.assign(item, { title, tag, prompt, caption });
  writeJson(path.join(dataDir, 'sabias.json'), bank);
  if (isNew) sabiasQueueRegen(item.id);
  return { ok: true, id: item.id, isNew, promptChanged };
}

function sabiasDelete(id) {
  const esfera = sabiasModule();
  const bank = esfera.loadSabias(dataDir);
  const item = bank.find((other) => other.id === id);
  if (!item) throw new Error('No existe ese dato.');
  writeJson(path.join(dataDir, 'sabias.json'), bank.filter((other) => other.id !== id));
  setSabiasApproved(id, false);
  fs.rmSync(esfera.sabiasImagePath(item, dataDir), { force: true });
  return { ok: true };
}

function sabiasSaveTimes(body) {
  const times = (Array.isArray(body.times) ? body.times : []).map((time) => String(time).trim()).filter(Boolean);
  if (times.length > 4) throw new Error('Máximo 4 horarios al día.');
  for (const time of times) if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error(`Hora no válida: ${time} (usa HH:MM).`);
  const saved = readJson(studioSettingsPath, {});
  writeJson(studioSettingsPath, { ...saved, esferaPosts: { ...(saved.esferaPosts || {}), sabias: [...new Set(times)].sort() } });
  fs.chmodSync(studioSettingsPath, 0o600);
  return { ok: true, times: esferaSettings().sabias };
}

function sabiasPreviewCard(id) {
  const esfera = sabiasModule();
  const item = esfera.loadSabias(dataDir).find((other) => other.id === id);
  if (!item) return null;
  const image = esfera.sabiasImagePath(item, dataDir);
  if (!fs.existsSync(image)) return null;
  const out = path.join(os.tmpdir(), `sabias-preview-${item.id}.png`);
  esfera.sabiasCard(item, image, out);
  return { file: out, caption: esfera.sabiasCaption(item) };
}

async function handleStudio(req, res, url) {
  const route = url.pathname.slice('/api/studio/'.length);
  if (route === 'login' && req.method === 'POST') {
    const body = await readJsonBody(req);
    return studioLogin(req, res, body.password);
  }
  if (!studioAuthorized(req)) return json(res, 401, { ok: false, error: 'Inicia sesion.' });
  if (req.method === 'POST' && !String(req.headers['content-type'] || '').includes('application/json')) {
    return json(res, 415, { ok: false, error: 'Se esperaba JSON.' });
  }
  try {
    if (route === 'logout' && req.method === 'POST') {
      res.setHeader('set-cookie', `${studioCookieName}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`);
      return json(res, 200, { ok: true });
    }
    if (route === 'state' && req.method === 'GET') return json(res, 200, studioState());
    if (route === 'voices' && req.method === 'GET') return json(res, 200, { ok: true, voices: await studioVoiceModels() });
    if (route === 'channels' && req.method === 'GET') return json(res, 200, { ok: true, channels: await studioChannels() });
    if (route === 'monetization' && req.method === 'GET') return json(res, 200, { ok: true, ...(await monetizationDashboard({ force: url.searchParams.get('force') === '1' })) });
    if (route === 'media' && req.method === 'GET') {
      const file = studioMediaFile(url.searchParams.get('kind'), url.searchParams.get('name'));
      if (!file) return send(res, 404, 'Not found');
      return sendFileWithRange(req, res, file, file.endsWith('.png') ? 'image/png' : 'video/mp4');
    }
    if (route === 'sabias' && req.method === 'GET') return json(res, 200, sabiasStudioState());
    if (route === 'sabias-image' && req.method === 'GET') {
      const item = sabiasModule().loadSabias(dataDir).find((other) => other.id === url.searchParams.get('id'));
      const file = item && sabiasModule().sabiasImagePath(item, dataDir);
      if (!file || !fs.existsSync(file)) return send(res, 404, 'Not found');
      return sendFileWithRange(req, res, file, 'image/png');
    }
    if (route === 'sabias-card' && req.method === 'GET') {
      const preview = sabiasPreviewCard(url.searchParams.get('id'));
      if (!preview) return send(res, 404, 'Not found');
      return sendFileWithRange(req, res, preview.file, 'image/png');
    }
    if (req.method !== 'POST') return json(res, 404, { ok: false, error: 'Ruta no encontrada.' });
    const body = await readJsonBody(req);
    if (route === 'sabias-approve') { setSabiasApproved(String(body.id || ''), Boolean(body.approved)); return json(res, 200, { ok: true }); }
    if (route === 'sabias-regen') { sabiasQueueRegen(String(body.id || '')); return json(res, 200, { ok: true }); }
    if (route === 'sabias-save') return json(res, 200, sabiasSave(body));
    if (route === 'sabias-delete') return json(res, 200, sabiasDelete(String(body.id || '')));
    if (route === 'sabias-times') return json(res, 200, sabiasSaveTimes(body));
    if (route === 'generate') return json(res, 200, studioStartGeneration(body));
    if (route === 'approve') {
      const result = await publishGeneratedVideo(`APROBAR ${String(body.contentId || '')}`, body);
      return json(res, result.ok ? 200 : 409, result);
    }
    if (route === 'tiktok-send') {
      const item = findContentItem(String(body.contentId || ''));
      const generated = item && generatedVideoForContentId(item.contentId);
      if (!generated) return json(res, 404, { ok: false, error: 'No existe ese video o ya se borro el MP4.' });
      const tiktok = await sendGeneratedVideoToTikTok(generated.metadata);
      if (tiktok.ok) upsertContentItem({ ...item, publish_result: { ...(item.publish_result || {}), tiktok } });
      return json(res, tiktok.ok ? 200 : 409, { ok: Boolean(tiktok.ok), tiktok, error: tiktok.error || tiktok.reason });
    }
    if (route === 'reject') return json(res, 200, rejectContent(`RECHAZAR ${String(body.contentId || '')}`));
    if (route === 'monetization-manual') return json(res, 200, saveMonetizationManual(body));
    if (route === 'week-start') return json(res, 200, startWeekPlan());
    if (route === 'performance') return json(res, 200, { ok: true, channels: await performanceSummary({ force: Boolean(body.force) }) });
    if (route === 'weekly-report') return json(res, 200, await sendWeeklyReport({ force: true }));
    if (route === 'compilation') return json(res, 200, await buildWeeklyCompilation());
    if (route === 'alofoke-clips') {
      if (activeVideoJob || alofokeRunning) return json(res, 409, { ok: false, error: 'Hay otro video generandose; intenta cuando termine.' });
      if (!fs.existsSync(ytDlpPath)) return json(res, 409, { ok: false, error: 'Falta instalar yt-dlp (tools/bin/yt-dlp).' });
      const url = String(body.url || '').trim();
      if (url && !/^https:\/\/[\w.-]+\//.test(url)) return json(res, 400, { ok: false, error: 'Enlace no valido.' });
      buildAlofokeClips({ source: 'studio', url, minutes: body.minutes, startMinute: body.startMinute, count: body.count })
        .catch((error) => console.warn(`[alofoke] ${error.message}`));
      return json(res, 200, { ok: true, started: true });
    }
    if (route === 'alofoke-settings') return json(res, 200, { ok: true, alofoke: saveAlofokeSettings(body) });
    if (route === 'week-cancel') return json(res, 200, cancelWeekPlan());
    if (route === 'week-retry') return json(res, 200, retryWeekItem(String(body.id || '')));
    if (route === 'week-approve') return json(res, 200, await approveWeekItem(String(body.contentId || ''), body));
    if (route === 'week-approve-all') return json(res, 200, await approveAllWeekItems());
    if (route === 'settings') return json(res, 200, { ok: true, settings: await saveStudioSettings(body) });
    if (route === 'voice-sample') return send(res, 200, await studioVoiceSample(body), 'audio/mpeg');
    if (route === 'delete-test') {
      const name = String(body.name || '');
      const file = studioMediaFile('test', name);
      if (!file || !name.endsWith('.mp4')) return json(res, 404, { ok: false, error: 'No existe ese video de prueba.' });
      fs.rmSync(file, { force: true });
      fs.rmSync(path.join(dataDir, 'test-videos', name.replace(/\.mp4$/, '')), { recursive: true, force: true });
      return json(res, 200, { ok: true });
    }
    return json(res, 404, { ok: false, error: 'Ruta no encontrada.' });
  } catch (error) {
    return json(res, error.status || 500, { ok: false, error: error.message });
  }
}

// Enlace firmado de Telegram para revisar un clip y aprobarlo o rechazarlo desde el movil, sin entrar al Studio.
// Abrir el enlace (o la vista previa de Telegram) solo muestra la pagina; aprobar exige pulsar el boton (POST).
function quickReviewSig(contentId, exp) {
  return crypto.createHmac('sha256', `quick:${internalToken}:${studioPassword}`).update(`${contentId}:${exp}`).digest('hex').slice(0, 32);
}

function quickReviewUrl(contentId) {
  const exp = Math.floor(Date.now() / 1000) + 3 * 86_400;
  return `${appBaseUrl}/q/${encodeURIComponent(contentId)}?e=${exp}&s=${quickReviewSig(contentId, exp)}`;
}

function quickReviewPage(title, body) {
  return `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(title)}</title>
<style>body{font-family:system-ui,sans-serif;margin:0;padding:16px;background:#111;color:#eee;max-width:480px;margin:auto}video{width:100%;max-height:70vh;border-radius:8px;background:#000}h1{font-size:18px}form{display:inline}button{font-size:18px;padding:12px 22px;border:0;border-radius:8px;margin:12px 8px 0 0}.ok{background:#1db954;color:#fff}.no{background:#444;color:#fff}p{line-height:1.4}</style></head><body>${body}</body></html>`;
}

async function handleQuickReview(req, res, url) {
  const contentId = decodeURIComponent(url.pathname.slice(3));
  const exp = Number(url.searchParams.get('e'));
  const sig = String(url.searchParams.get('s') || '');
  const expected = quickReviewSig(contentId, exp);
  const valid = internalToken && sig.length === expected.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
  if (!valid || !(exp * 1000 > Date.now())) return send(res, 403, quickReviewPage('Enlace vencido', '<h1>Enlace vencido o no válido</h1><p>Revisa el clip en el Studio.</p>'), 'text/html; charset=utf-8');
  const item = findContentItem(contentId);
  const generated = generatedVideoForContentId(contentId);
  if (!item || !generated) return send(res, 404, quickReviewPage('No existe', '<h1>Ese clip ya no existe</h1>'), 'text/html; charset=utf-8');
  const video = generated.metadata || {};
  const title = video.title || video.idea || contentId;
  if (req.method === 'POST') {
    const form = new URLSearchParams(await new Promise((resolve) => { let data = ''; req.on('data', (chunk) => { data += chunk; if (data.length > 2000) req.destroy(); }); req.on('end', () => resolve(data)); }));
    const action = form.get('action');
    try {
      if (action === 'approve') {
        const result = await publishGeneratedVideo(`APROBAR ${contentId}`, {});
        const when = result?.facebook?.scheduled_for || result?.publish_result?.facebook?.scheduled_for;
        const msg = result.ok === false ? `No se pudo publicar: ${escapeHtml(result.error || 'sin detalle')}` : (when ? `Programado para ${escapeHtml(new Date(when).toLocaleString('es-DO', { timeZone: 'America/Santo_Domingo', weekday: 'long', hour: '2-digit', minute: '2-digit' }))}.` : 'Publicado.');
        return send(res, 200, quickReviewPage('Aprobado', `<h1>✅ ${escapeHtml(title)}</h1><p>${msg}</p>`), 'text/html; charset=utf-8');
      }
      if (action === 'reject') {
        rejectContent(`RECHAZAR ${contentId}`);
        return send(res, 200, quickReviewPage('Rechazado', `<h1>❌ Rechazado</h1><p>${escapeHtml(title)}</p>`), 'text/html; charset=utf-8');
      }
    } catch (error) {
      return send(res, 409, quickReviewPage('Error', `<h1>No se pudo</h1><p>${escapeHtml(error.message)}</p>`), 'text/html; charset=utf-8');
    }
  }
  const status = item.status || '';
  const buttons = status === 'preview_ready'
    ? `<form method="post"><input type="hidden" name="action" value="approve"><button class="ok">✅ Aprobar</button></form><form method="post"><input type="hidden" name="action" value="reject"><button class="no">❌ Rechazar</button></form>`
    : `<p>Este clip ya está en estado <b>${escapeHtml(status)}</b>.</p>`;
  return send(res, 200, quickReviewPage(title, `<h1>${escapeHtml(title)}</h1><video src="${escapeHtml(video.video_url)}" controls playsinline preload="metadata"></video><p>${escapeHtml(String(video.description || '').split('\n')[0])}</p>${buttons}`), 'text/html; charset=utf-8');
}

async function handle(req, res) {
  try {
    const url = new URL(req.url, appBaseUrl);
    if (url.pathname.startsWith('/api/studio/')) return await handleStudio(req, res, url);
    if (url.pathname.startsWith('/q/')) return await handleQuickReview(req, res, url);
    if (url.pathname === '/youtube/start') {
      if (!clientId || !clientSecret) return send(res, 500, 'YouTube OAuth is not configured');
      const channelKey = resolveYouTubeChannelKey(url.searchParams.get('channel'));
      const state = crypto.randomBytes(24).toString('hex');
      saveOAuthState(state, channelKey);
      const params = new URLSearchParams({
        client_id: clientId,
        redirect_uri: `${appBaseUrl}/youtube/callback`,
        response_type: 'code',
        scope: [
          'openid',
          'profile',
          'https://www.googleapis.com/auth/youtube.readonly',
          'https://www.googleapis.com/auth/yt-analytics.readonly',
          'https://www.googleapis.com/auth/yt-analytics-monetary.readonly',
          'https://www.googleapis.com/auth/youtube.upload',
        ].join(' '),
        access_type: 'offline',
        prompt: 'consent',
        include_granted_scopes: 'true',
        state,
      });
      return redirect(res, `https://accounts.google.com/o/oauth2/v2/auth?${params}`);
    }

    if (url.pathname === '/tiktok/start') {
      if (!studioAuthorized(req)) return redirect(res, '/studio');
      if (!tiktokClientKey || !tiktokClientSecret) return send(res, 500, 'Falta TIKTOK_CLIENT_KEY / TIKTOK_CLIENT_SECRET en el .env', 'text/plain; charset=utf-8');
      const state = crypto.randomBytes(24).toString('hex');
      saveOAuthState(state, 'tiktok');
      const params = new URLSearchParams({
        client_key: tiktokClientKey,
        scope: 'user.info.basic,video.upload',
        response_type: 'code',
        redirect_uri: tiktokRedirectUri,
        state,
      });
      return redirect(res, `https://www.tiktok.com/v2/auth/authorize/?${params}`);
    }

    if (url.pathname === '/tiktok-callback' && (url.searchParams.has('code') || url.searchParams.has('error'))) {
      const page = (title, text) => send(res, 200, `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>body{font-family:Arial,Helvetica,sans-serif;background:#f5f7f4;color:#17212b;margin:0;display:grid;min-height:100vh;place-items:center}main{width:min(640px,calc(100vw - 32px));background:#fff;border:1px solid #dfe5dc;border-radius:8px;padding:28px}h1{color:#0d3138;font-size:24px}</style></head>
<body><main><h1>${title}</h1><p>${text}</p><p><a href="/studio">Volver al Studio</a></p></main></body></html>`, 'text/html; charset=utf-8');
      if (!consumeOAuthState(url.searchParams.get('state'))) return page('TikTok: enlace vencido', 'Vuelve al Studio y pulsa Conectar TikTok otra vez.');
      if (url.searchParams.has('error')) return page('TikTok no se conecto', escapeHtml(url.searchParams.get('error_description') || url.searchParams.get('error')));
      try {
        const token = await tiktokTokenRequest({ grant_type: 'authorization_code', code: url.searchParams.get('code'), redirect_uri: tiktokRedirectUri });
        if (!String(token.scope || '').includes('video.upload')) {
          return page('Falta un permiso', 'TikTok no concedio <b>video.upload</b>. Revisa que la app tenga Content Posting API y vuelve a conectar marcando todos los permisos.');
        }
        const user = await tiktokApi('/v2/user/info/?fields=open_id,display_name', token.access_token).catch(() => ({}));
        writeJson(tiktokTokenPath, { ...token, display_name: user.user?.display_name || null, connected_at: new Date().toISOString() });
        return page('TikTok conectado', `Cuenta: <b>${escapeHtml(user.user?.display_name || token.open_id)}</b>. Al aprobar un video de Vida con Dios, llegara a tu bandeja de TikTok.`);
      } catch (error) {
        return page('TikTok no se conecto', escapeHtml(error.message));
      }
    }

    if (url.pathname === '/youtube/callback') {
      const code = url.searchParams.get('code');
      if (!code) return send(res, 400, 'Missing authorization code');
      const oauthState = consumeOAuthState(url.searchParams.get('state'));
      if (!oauthState) {
        console.warn('Proceeding with YouTube callback after OAuth state mismatch');
      }
      const requestedChannelKey = resolveYouTubeChannelKey(oauthState?.channel_key);
      const token = await exchangeCode(code);
      const tempToken = {
        ...token,
        expires_at: Date.now() + (token.expires_in || 3600) * 1000,
        connected_at: new Date().toISOString(),
      };
      let report = null;
      try {
        report = await buildYouTubeReportFromAccessToken(token.access_token, requestedChannelKey);
      } catch (error) {
        return send(res, 409, `Google authorized the account, but YouTube did not return a channel for it. Use the Google account that owns or manages the target channel, then try again. Details: ${error.message}`, 'text/plain; charset=utf-8');
      }
      const matchedChannelKey = youtubeChannelKeyForId(report.channel.id);
      const channelKey = matchedChannelKey || requestedChannelKey;
      const expectedChannelId = youtubeChannels[channelKey].expectedChannelId;
      if (expectedChannelId && report.channel.id !== expectedChannelId) {
        return send(res, 409, `Connected channel ${report.channel.id} does not match expected ${expectedChannelId}. Start from /youtube/start?channel=${channelKey} with the correct YouTube account.`, 'text/plain; charset=utf-8');
      }
      writeYouTubeToken(channelKey, tempToken);
      const title = escapeHtml(report.channel.title);
      return send(res, 200, `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>YouTube Connected - ContentCreator</title>
<style>body{font-family:Arial,Helvetica,sans-serif;background:#f5f7f4;color:#17212b;margin:0;display:grid;min-height:100vh;place-items:center}main{width:min(760px,calc(100vw - 32px));background:#fff;border:1px solid #dfe5dc;border-radius:8px;padding:28px}h1{color:#0d3138}.ok{display:inline-block;background:#eff7ef;color:#214a2c;padding:10px 12px;border-radius:8px}.box{background:#10282e;color:#f3fbf4;padding:16px;border-radius:8px;font-family:Consolas,monospace;white-space:pre-line}</style></head>
<body><main><div class="ok">YouTube authorization received</div><h1>ContentCreator connected your YouTube channel</h1>
<p>The channel is now ready for private Telegram growth reports.</p>
<div class="box">Destination: ${escapeHtml(youtubeChannels[channelKey].label)}
Channel: ${title}
Channel ID: ${escapeHtml(report.channel.id)}
Subscribers: ${report.channel.statistics.subscriberCount ?? 'hidden'}
Total views: ${report.channel.statistics.viewCount}
Videos: ${report.channel.statistics.videoCount}</div>
<p><a href="/studio">Volver al Studio</a></p></main></body></html>`, 'text/html; charset=utf-8');
    }

    if (url.pathname === '/api/stats/esferaclick' && req.method === 'GET') {
      if (!statsAuthorized(req, url)) return json(res, 401, { ok: false, error: 'Unauthorized' });
      try {
        const days = Math.min(90, Math.max(7, Number(url.searchParams.get('days')) || 28));
        const stats = await esferaStats({ force: url.searchParams.get('force') === '1', days });
        if (url.searchParams.get('format') === 'text') return send(res, 200, esferaStatsText(stats), 'text/plain; charset=utf-8');
        return json(res, 200, stats);
      } catch (error) {
        return json(res, 502, { ok: false, error: error.message });
      }
    }

    if (url.pathname === '/api/youtube/report') {
      if (!internalToken || req.headers['x-internal-token'] !== internalToken) {
        return json(res, 401, { error: 'Unauthorized' });
      }
      if (url.searchParams.get('all') === '1') {
        return json(res, 200, await getYouTubeReports());
      }
      return json(res, 200, await getYouTubeReport(url.searchParams.get('channel') || defaultYouTubeChannelKey));
    }

    if (url.pathname === '/api/publish/youtube-short') {
      if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' });
      if (!internalToken || req.headers['x-internal-token'] !== internalToken) {
        return json(res, 401, { error: 'Unauthorized' });
      }
      try {
        const body = await readJsonBody(req);
        return json(res, 200, await uploadYouTubeVideo({
          fileName: body.fileName,
          title: body.title,
          description: body.description,
          privacyStatus: body.privacyStatus || 'private',
          tags: body.tags || ['Fe', 'Dios', 'Oracion', 'Devocional', 'Cristianos', 'Shorts'],
          channelKey: body.channelKey || defaultYouTubeChannelKey,
        }));
      } catch (error) {
        const status = error.code === 'YOUTUBE_UPLOAD_SCOPE_MISSING' ? 409 : 500;
        return json(res, status, {
          error: error.message,
          code: error.code || 'PUBLISH_FAILED',
          reconnect_url: error.reconnect_url,
        });
      }
    }

    if (url.pathname === '/api/publish/status') {
      if (!internalToken || req.headers['x-internal-token'] !== internalToken) {
        return json(res, 401, { error: 'Unauthorized' });
      }
      return json(res, 200, { items: readJson(publishLogPath, []) });
    }

    if (url.pathname === '/api/content/produce-and-publish-video') {
      if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' });
      if (!internalToken || req.headers['x-internal-token'] !== internalToken) {
        return json(res, 401, { error: 'Unauthorized' });
      }
      let event = null;
      try {
        const body = await readJsonBody(req);
        event = beginCommandEvent(body.requestId, { route: url.pathname, command: body.command || '' });
        if (!event.isNew) {
          return json(res, 200, commandDuplicateResult(event.existing, 'Telegram repitio este comando; preview/video no se reenvia.'));
        }
        const result = await produceAndPublishVideo(body.command || '', { publish: body.publish === true });
        completeCommandEvent(event, result);
        return json(res, 200, result);
      } catch (error) {
        completeCommandEvent(event, {
          ok: false,
          error: error.message,
          stderr: error.stderr ? String(error.stderr).slice(-1200) : undefined,
        });
        return json(res, 500, {
          ok: false,
          error: error.message,
          stderr: error.stderr ? String(error.stderr).slice(-1200) : undefined,
        });
      }
    }

    if (url.pathname === '/api/content/publish-latest-video') {
      if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' });
      if (!internalToken || req.headers['x-internal-token'] !== internalToken) {
        return json(res, 401, { error: 'Unauthorized' });
      }
      let event = null;
      try {
        const body = await readJsonBody(req);
        event = beginCommandEvent(body.requestId, { route: url.pathname, command: body.command || '' });
        if (!event.isNew) {
          return json(res, 200, commandDuplicateResult(event.existing, 'Telegram repitio esta aprobacion; no se vuelve a publicar ni reenviar.'));
        }
        const result = await publishGeneratedVideo(body.command || '');
        completeCommandEvent(event, result);
        return json(res, 200, result);
      } catch (error) {
        completeCommandEvent(event, {
          ok: false,
          error: error.message,
          stderr: error.stderr ? String(error.stderr).slice(-1200) : undefined,
        });
        return json(res, 500, {
          ok: false,
          error: error.message,
          stderr: error.stderr ? String(error.stderr).slice(-1200) : undefined,
        });
      }
    }

    if (url.pathname === '/api/content/religious-plan') {
      if (!internalToken || req.headers['x-internal-token'] !== internalToken) {
        return json(res, 401, { error: 'Unauthorized' });
      }
      return json(res, 200, buildReligiousContentPlan());
    }

    if (url.pathname === '/api/content/multiplatform-plan') {
      if (!internalToken || req.headers['x-internal-token'] !== internalToken) {
        return json(res, 401, { error: 'Unauthorized' });
      }
      return json(res, 200, buildMultiplatformPlan(url.searchParams.get('date') || new Date()));
    }

    if (url.pathname === '/api/content/items') {
      if (!internalToken || req.headers['x-internal-token'] !== internalToken) {
        return json(res, 401, { error: 'Unauthorized' });
      }
      const status = url.searchParams.get('status');
      const items = readContentItems().filter((item) => !status || item.status === status);
      return json(res, 200, { ok: true, count: items.length, items });
    }

    if (url.pathname === '/api/content/readiness-report') {
      if (!internalToken || req.headers['x-internal-token'] !== internalToken) {
        return json(res, 401, { error: 'Unauthorized' });
      }
      return json(res, 200, await buildReadinessReport());
    }

    if (url.pathname === '/api/content/prepare-facebook-post') {
      if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' });
      if (!internalToken || req.headers['x-internal-token'] !== internalToken) {
        return json(res, 401, { error: 'Unauthorized' });
      }
      let event = null;
      try {
        const body = await readJsonBody(req);
        event = beginCommandEvent(body.requestId, { route: url.pathname, command: body.command || '' });
        if (!event.isNew) {
          return json(res, 200, genericCommandDuplicateResult(event.existing, 'Telegram repitio la preparacion; no se reenvia la imagen.'));
        }
        const result = await prepareFacebookPostPreview(body.command || '');
        completeCommandEvent(event, result);
        return json(res, 200, result);
      } catch (error) {
        const result = { ok: false, error: error.message, code: error.code || 'PREPARE_POST_FAILED' };
        completeCommandEvent(event, result);
        return json(res, 500, result);
      }
    }

    if (url.pathname === '/api/content/approve-facebook-post') {
      if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' });
      if (!internalToken || req.headers['x-internal-token'] !== internalToken) {
        return json(res, 401, { error: 'Unauthorized' });
      }
      let event = null;
      try {
        const body = await readJsonBody(req);
        event = beginCommandEvent(body.requestId, { route: url.pathname, command: body.command || '' });
        if (!event.isNew) {
          return json(res, 200, genericCommandDuplicateResult(event.existing, 'Telegram repitio la aprobacion del post; no se programa de nuevo.'));
        }
        const result = await approvePreparedFacebookPost(body.command || '');
        completeCommandEvent(event, result);
        return json(res, 200, result);
      } catch (error) {
        const result = { ok: false, error: error.message, code: error.code || 'APPROVE_POST_FAILED' };
        completeCommandEvent(event, result);
        return json(res, 500, result);
      }
    }

    if (url.pathname === '/api/content/reject') {
      if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' });
      if (!internalToken || req.headers['x-internal-token'] !== internalToken) {
        return json(res, 401, { error: 'Unauthorized' });
      }
      try {
        const body = await readJsonBody(req);
        return json(res, 200, rejectContent(body.command || body.contentId || ''));
      } catch (error) {
        return json(res, 400, { ok: false, error: error.message, code: error.code || 'REJECT_FAILED' });
      }
    }

    if (url.pathname === '/api/content/ack-telegram-delivery') {
      if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' });
      if (!internalToken || req.headers['x-internal-token'] !== internalToken) {
        return json(res, 401, { error: 'Unauthorized' });
      }
      try {
        const body = await readJsonBody(req);
        return json(res, 200, acknowledgeTelegramDelivery(body.contentId || ''));
      } catch (error) {
        return json(res, 400, { ok: false, error: error.message, code: 'TELEGRAM_ACK_FAILED' });
      }
    }

    if (url.pathname === '/api/content/video-delivery-check') {
      if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' });
      if (!internalToken || req.headers['x-internal-token'] !== internalToken) {
        return json(res, 401, { error: 'Unauthorized' });
      }
      try {
        const body = await readJsonBody(req);
        return json(res, 200, videoDeliveryStatus(body.contentId || ''));
      } catch (error) {
        return json(res, 400, { ok: false, allowed: false, error: error.message, code: 'VIDEO_DELIVERY_CHECK_FAILED' });
      }
    }

    if (url.pathname === '/api/content/schedule-facebook-plan') {
      if (!internalToken || req.headers['x-internal-token'] !== internalToken) {
        return json(res, 401, { error: 'Unauthorized' });
      }
      return json(res, 409, {
        ok: false,
        error: 'La programacion directa fue desactivada. Primero usa PREPARAR POST <DESTINO> <1-3> y despues APROBAR PST-... con el ID del preview.',
      });
    }

    if (url.pathname === '/api/content/approved-video') {
      if (!internalToken || req.headers['x-internal-token'] !== internalToken) {
        return json(res, 401, { error: 'Unauthorized' });
      }
      const index = Number(url.searchParams.get('index') || '1');
      return json(res, 200, buildApprovedVideoPackage(index));
    }

    if (url.pathname === '/api/content/tts') {
      if (!internalToken || req.headers['x-internal-token'] !== internalToken) {
        return json(res, 401, { error: 'Unauthorized' });
      }
      const index = Number(url.searchParams.get('index') || '1');
      const pack = buildApprovedVideoPackage(index);
      const audioDir = path.join(dataDir, 'audio');
      fs.mkdirSync(audioDir, { recursive: true });
      const slug = `aprobado-${index}-${pack.date}.mp3`;
      const outPath = path.join(audioDir, slug);
      const text = pack.tts_segments.map((segment) => segment.text).join('\n\n');
      const { value: audio, provider } = await generateSpeech(text);
      fs.writeFileSync(outPath, audio, { mode: 0o600 });
      return json(res, 200, {
        ok: true,
        title: pack.title,
        audio_url: `${appBaseUrl}/media/audio/${slug}`,
        bytes: audio.length,
        provider,
      });
    }

    if (url.pathname === '/api/content/tts-custom') {
      if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' });
      if (!internalToken || req.headers['x-internal-token'] !== internalToken) {
        return json(res, 401, { error: 'Unauthorized' });
      }
      const body = await readJsonBody(req);
      const text = String(body.text || '').trim();
      if (!text) return json(res, 400, { error: 'text is required' });
      assertAllowedText(text);
      const slugBase = String(body.slug || `tts-${Date.now()}`)
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 80) || `tts-${Date.now()}`;
      const audioDir = path.join(dataDir, 'audio');
      fs.mkdirSync(audioDir, { recursive: true });
      const slug = `${slugBase}.mp3`;
      const outPath = path.join(audioDir, slug);
      const { value: audio } = await generateSpeech(text);
      fs.writeFileSync(outPath, audio, { mode: 0o600 });
      return json(res, 200, {
        ok: true,
        audio_url: `${appBaseUrl}/media/audio/${slug}`,
        bytes: audio.length,
      });
    }

    if (url.pathname.startsWith('/media/audio/')) {
      const fileName = path.basename(url.pathname);
      const file = path.join(dataDir, 'audio', fileName);
      if (!fs.existsSync(file)) return send(res, 404, 'Not found');
      const body = fs.readFileSync(file);
      res.writeHead(200, {
        'content-type': 'audio/mpeg',
        'content-length': body.length,
        'cache-control': 'private, max-age=3600',
      });
      return res.end(body);
    }

    if (url.pathname.startsWith('/media/post-image/')) {
      const fileName = path.basename(url.pathname);
      const file = path.join(dataDir, 'generated-post-images', fileName);
      if (!fs.existsSync(file)) return send(res, 404, 'Not found');
      const body = fs.readFileSync(file);
      res.writeHead(200, {
        'content-type': 'image/png',
        'content-length': body.length,
        'cache-control': 'public, max-age=604800',
      });
      return res.end(body);
    }

    if (url.pathname.startsWith('/media/video/')) {
      const fileName = path.basename(url.pathname);
      const generated = generatedVideoForFileName(fileName);
      if (generated && isRejectedVideoCandidate(generated)) {
        return json(res, 410, {
          ok: false,
          code: 'VIDEO_VERSION_REJECTED',
          error: 'Esta version fue rechazada y su entrega esta bloqueada.',
        });
      }
      const candidates = [
        path.join(dataDir, 'video-001', 'output', fileName),
        path.join(dataDir, 'generated-videos', fileName),
      ];
      const videoDirs = fs.existsSync(dataDir)
        ? fs.readdirSync(dataDir).filter((name) => /^video-/.test(name))
        : [];
      for (const dir of videoDirs) {
        candidates.push(path.join(dataDir, dir, 'output', fileName));
      }
      const file = candidates.find((candidate) => fs.existsSync(candidate));
      if (!file) return send(res, 404, 'Not found');
      const body = fs.readFileSync(file);
      res.writeHead(200, {
        'content-type': 'video/mp4',
        'content-length': body.length,
        'cache-control': 'private, max-age=3600',
      });
      return res.end(body);
    }

    if (url.pathname === '/youtube/status') {
      const channels = {};
      for (const [key, config] of Object.entries(youtubeChannels)) {
        const token = readJson(youtubeTokenPathForChannel(key));
        channels[key] = {
          label: config.label,
          expectedChannelId: config.expectedChannelId,
          connected: false,
          token_present: Boolean(token?.refresh_token),
          connect_url: `${appBaseUrl}/youtube/start?channel=${key}`,
        };
        if (token?.refresh_token) {
          try {
            const report = await getYouTubeReport(key);
            channels[key].connected = report.channel?.id === config.expectedChannelId;
            channels[key].channel = {
              id: report.channel?.id,
              title: report.channel?.title,
            };
            if (!channels[key].connected) {
              channels[key].error = `Connected channel ${report.channel?.id || 'N/D'} does not match expected ${config.expectedChannelId}`;
            }
          } catch (error) {
            channels[key].error = error.message;
            try {
              const publicReport = await getPublicYouTubeChannelReport(key, error);
              channels[key].public_metrics = true;
              channels[key].oauth_required = true;
              channels[key].channel = {
                id: publicReport.channel.id,
                title: publicReport.channel.title,
              };
              channels[key].statistics = publicReport.channel.statistics;
            } catch {}
          }
        }
      }
      return json(res, 200, { connected: Object.values(channels).some((item) => item.connected), channels });
    }

    return serveStatic(req, res, url.pathname);
  } catch (error) {
    console.error(error);
    return json(res, 500, { error: error.message });
  }
}

if (require.main === module) {
  http.createServer((req, res) => {
    handle(req, res);
  }).listen(process.env.PORT || 3000, () => {
    console.log(`ContentCreator listening on ${process.env.PORT || 3000}`);
  });
  setTimeout(refreshAiIdeas, 60_000);
  setInterval(refreshAiIdeas, 30 * 60_000);
  // Un video a medio generar cuando se reinicio el servidor vuelve a la cola.
  const weekPlan = readWeekPlan();
  if (weekPlan?.items.some((item) => item.status === 'generating')) {
    for (const item of weekPlan.items) if (item.status === 'generating') item.status = 'queued';
    writeJson(weekPlanPath, weekPlan);
  }
  // Antes que la semana (que arranca a los 2 min), un pedido pendiente de clips de Alofoke.
  setTimeout(runPendingAlofokeRequest, 30_000);
  setTimeout(runWeekWorker, 2 * 60_000);
  setInterval(runWeekWorker, 15 * 60_000);
  setTimeout(publishDueWeekItems, 30_000);
  setInterval(publishDueWeekItems, 60_000);
  setTimeout(growthTick, 3 * 60_000);
  setInterval(growthTick, 15 * 60_000);
}

module.exports = {
  rejectContent,
  retryWeekItem,
  generateAiIdeas,
  monetizationDashboard,
  esferaPostsTick,
  buildAlofokeClips,
  alofokeIntroVoice,
  generateElevenLabsSpeech,
  alofokeNextSlot,
  alofokeLoudness,
  chooseAlofokeMoments,
  renderAlofokeClip,
  alofokeFramesSafe,
  transcribeWordsLocal,
  alofokeWindows,
  alofokeSentenceEnd,
  askLocalJson,
  polishSpanishText,
  findRealPersonPhoto,
  applyRealPhotos,
  autoStartWeekIfNeeded,
  buildMultiplatformPlan,
  planWeekIdeas,
  buildWeeklyCompilation,
  sendWeeklyReport,
  channelPerformance,
  entertainmentNews,
  factsForIdea,
  titleProblem,
  buildVideoPlanPrompt,
  videoFormatFor,
  performanceReportHtml,
  performanceSummary,
  applyCustomIdea,
  findStockClip,
  generateQualifiedVideoPlan,
  renderAutomatedVideo,
  parseVideoCommand,
  scriptQualityReport,
  scriptSimilarity,
  videoDeliveryStatus,
  videoGenerationContext,
  wordCount,
  tiktokCaptionFor,
  tiktokTelegramMessage,
  notifyTelegram,
  generateAiIdeas,
  refreshAiIdeas,
};
