/**
 * Shadow Nexus Social — Cloudflare R2 Upload + Serve Worker
 *
 * Cloudflare handles ALL media storage for Shadow Nexus Social:
 *   - Profile pictures
 *   - Post images, videos, music files
 *   - Message media attachments
 *
 * Firebase stores only the public URL + file metadata.
 *
 * Routes:
 *   GET  /{key}  — serves a file from R2 with CDN caching
 *   POST /       — uploads a file to R2, returns public URL
 *
 * Security:
 *   - Origin whitelist (ALLOWED_ORIGINS)
 *   - MIME type allowlist (images / video / audio only)
 *   - 200 MB max file size
 *   - User UID scoped storage paths
 *   - Security response headers on every response
 *   - Rate-limit hint headers (enforce limits in Cloudflare dashboard)
 */

const MAX_SIZE_IMAGE = 10   * 1024 * 1024;        // 10 MB  — images
const MAX_SIZE_VIDEO = 2048 * 1024 * 1024;        // 2 GB   — video (SFL allows 2 GB)
const MAX_SIZE_AUDIO = 200  * 1024 * 1024;        // 200 MB — audio / music
const MAX_SIZE       = MAX_SIZE_VIDEO;            // absolute upper bound

const ALLOWED_ORIGINS = [
  'https://shadownexussocial.online',
  'https://www.shadownexussocial.online',
  'https://chrislegendofshadows.com',
  'https://www.chrislegendofshadows.com',
  'https://shadowfirelive.com',
  'https://www.shadowfirelive.com',
  'https://horr-a08f4.web.app',
  'https://horr-a08f4.firebaseapp.com',
  'https://legend200711.github.io',
  'http://localhost',
  'http://127.0.0.1'
];

// ── MIME type allowlist ───────────────────────────────────────────────────────
function isAllowedType(mime) {
  if (!mime) return false;
  const m = mime.toLowerCase().split(';')[0].trim();
  return (
    m.startsWith('image/') ||
    m.startsWith('video/') ||
    m.startsWith('audio/') ||
    m === 'application/octet-stream' // fallback for some mobile browsers
  );
}

// ── CORS headers ──────────────────────────────────────────────────────────────
function corsHeaders(origin) {
  // Exact-match production domains; allow any localhost/127.0.0.1 port for dev.
  const isAllowed = origin && (
    ALLOWED_ORIGINS.filter(o => !o.startsWith('http://localhost') && !o.startsWith('http://127.0.0.1')).includes(origin) ||
    /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)
  );
  const allowedOrigin = isAllowed ? origin : ALLOWED_ORIGINS[0];
  return {
    'Access-Control-Allow-Origin':   allowedOrigin,
    'Access-Control-Allow-Methods':  'GET, POST, PATCH, DELETE, OPTIONS',
    // Authorization is required for all upload/delete endpoints.
    'Access-Control-Allow-Headers':  'Content-Type, Authorization, X-User-UID, Upload-Offset, Upload-Length, Tus-Resumable, Range',
    // Expose byte-range headers so audio/video elements can read them cross-origin
    'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges, ETag',
    'Access-Control-Max-Age':        '86400',
    // Required when Access-Control-Allow-Origin varies per request
    'Vary':                          'Origin',
  };
}

// ── Security headers added to every response ──────────────────────────────────
function securityHeaders() {
  return {
    // Prevent MIME sniffing
    'X-Content-Type-Options': 'nosniff',
    // Block pages from being embedded in iframes (clickjacking)
    'X-Frame-Options': 'DENY',
    // XSS protection for older browsers
    'X-XSS-Protection': '1; mode=block',
    // Rate-limit hint (actual limits enforced via Cloudflare dashboard WAF rules)
    'X-RateLimit-Limit':     '100',
    'X-RateLimit-Window':    '60',
    // CDN hint — vary caching per origin
    'Vary': 'Origin',
    // Strict-Transport-Security (HTTPS only)
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
    // Referrer policy
    'Referrer-Policy': 'strict-origin-when-cross-origin',
  };
}

// ── Merge multiple header objects ─────────────────────────────────────────────
function mergeHeaders(...objs) {
  return Object.assign({}, ...objs);
}

// ── Extension → MIME fallback ─────────────────────────────────────────────────
function mimeFromExt(filename) {
  const ext = (filename || '').split('.').pop().toLowerCase();
  const map = {
    jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png',
    gif: 'image/gif',  webp: 'image/webp', svg: 'image/svg+xml',
    mp4: 'video/mp4',  mov: 'video/quicktime',
    avi: 'video/x-msvideo', mkv: 'video/x-matroska', m4v: 'video/mp4',
    // webm is a video container by default — audio-only webm is rare and browsers
    // report it correctly when they know the MIME. Mapping to video/webm preserves
    // correct Content-Type for video files uploaded as application/octet-stream.
    webm: 'video/webm',
    mp3: 'audio/mpeg', m4a: 'audio/mp4',  aac: 'audio/aac',
    ogg: 'audio/ogg',  wav: 'audio/wav',  flac: 'audio/flac',
    opus: 'audio/ogg',
  };
  return map[ext] || null;
}

// ── Shared: sign a LiveKit JWT ────────────────────────────────────────────────
async function signLiveKitJwt(apiKey, apiSecret, payload) {
  const b64url = s => btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const enc    = s => b64url(unescape(encodeURIComponent(s)));
  const header = { alg: 'HS256', typ: 'JWT' };
  const h = enc(JSON.stringify(header));
  const p = enc(JSON.stringify(payload));
  const sigInput = `${h}.${p}`;
  const keyData  = new TextEncoder().encode(apiSecret);
  const msgData  = new TextEncoder().encode(sigInput);
  const cryptoKey = await crypto.subtle.importKey(
    'raw', keyData, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const sigBuffer = await crypto.subtle.sign('HMAC', cryptoKey, msgData);
  const sigB64 = btoa(String.fromCharCode(...new Uint8Array(sigBuffer)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${sigInput}.${sigB64}`;
}

// ══════════════════════════════════════════════════════════════════════════════
//  SNX LIVE — self-hosted mediasoup media backend
//  These routes replace the LiveKit endpoints below.
//  The Cloudflare Worker acts as the secure credential/token vending layer.
//  Actual WebRTC/RTP media runs on the self-hosted mediasoup VPS.
// ══════════════════════════════════════════════════════════════════════════════

// ── Shared utility: sign an HMAC-SHA256 SNX token ────────────────────────────
// token format: base64url(payload).base64url(signature)
// Stored Worker secret: SNX_MEDIA_SERVER_SECRET
async function _signSnxToken(secret, payload) {
  const enc = new TextEncoder();
  const key  = await crypto.subtle.importKey(
    'raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const payloadB64 = btoa(JSON.stringify(payload))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(payloadB64));
  const sigB64 = btoa(String.fromCharCode(...new Uint8Array(sig)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
  return payloadB64 + '.' + sigB64;
}

// ── [GUESTBOX-001] Live room roles, checked on the server ───────────────────
// The Realtime Database is the source of truth: liveRooms/{roomId}.hostId is
// set by the host when the room is created (database rules: only the creator
// can set it), and liveRooms/{roomId}/guests/{0-3} holds the guests the host
// accepted (only the host can write it). liveRooms is publicly readable, so
// no credentials are needed. Previously the worker trusted the app: anyone
// asking with canPublish=true got a guest publishing token, and the KV
// host record could be claimed by whoever registered the room name first.
const SNX_RTDB_URL_DEFAULT = 'https://horr-a08f4-default-rtdb.firebaseio.com';
const SNX_ROOM_NAME_RE = /^[A-Za-z0-9_-]{1,100}$/;

async function _snxLiveRoom(env, roomName) {
  if (!SNX_ROOM_NAME_RE.test(roomName || '')) return null;
  const base = (env.FIREBASE_DATABASE_URL || SNX_RTDB_URL_DEFAULT).replace(/\/+$/, '');
  try {
    const r = await fetch(base + '/liveRooms/' + roomName + '.json');
    if (!r.ok) return null;
    const room = await r.json();
    return (room && typeof room === 'object') ? room : null;
  } catch (_) { return null; }
}

// 'host' | 'guest' | 'viewer' | null (room missing or not live)
function _snxLiveRoleIn(room, uid) {
  if (!room || room.status !== 'live') return null;
  if (room.hostId && room.hostId === uid) return 'host';
  const g = room.guests || {};
  for (const k of Object.keys(g)) {
    if (/^[0-3]$/.test(k) && g[k] && g[k].uid === uid) return 'guest';
  }
  return 'viewer';
}

// ── POST /snx-live/room ───────────────────────────────────────────────────────
// Host pre-registers a Live room so the Worker can record the roomId→hostId
// mapping for downstream authorization checks (remove-guest, end-live, etc.).
// Body: { roomName }
async function handleSnxLiveRoom(request, env, cors, sec) {
  if (request.method !== 'POST') {
    return new Response('Method not allowed', { status: 405, headers: mergeHeaders(cors, sec) });
  }
  let uid;
  try { uid = await _requireAuth(request, env); } catch (e) {
    return new Response(JSON.stringify({ error: e.message }),
      { status: e.status || 401, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
  }

  let body;
  try { body = await request.json(); } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON' }),
      { status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
  }

  const { roomName } = body || {};
  if (!roomName) {
    return new Response(JSON.stringify({ error: 'roomName is required' }),
      { status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
  }

  // Store roomId→hostId in Workers KV if available; otherwise no-op (room is created
  // on first JOIN on the media server, host authorization checked there via token role).
  if (env.SNX_LIVE_KV) {
    try {
      await env.SNX_LIVE_KV.put('room:' + roomName, JSON.stringify({ hostId: uid, createdAt: Date.now() }), { expirationTtl: 86400 });
    } catch (_) {}
  }

  return new Response(JSON.stringify({ roomName, registered: true }),
    { status: 200, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
}

// ── POST /snx-live/token ──────────────────────────────────────────────────────
// Issues a short-lived SNX session token for a participant to JOIN the media room.
// Body: { roomName, participantName, canPublish }
// Returns: { token, url }   — token is HMAC-signed, url is the media server WSS endpoint.
async function handleSnxLiveToken(request, env, cors, sec) {
  if (request.method !== 'POST') {
    return new Response('Method not allowed', { status: 405, headers: mergeHeaders(cors, sec) });
  }
  let verifiedUid;
  try { verifiedUid = await _requireAuth(request, env); } catch (e) {
    return new Response(JSON.stringify({ error: e.message }),
      { status: e.status || 401, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
  }

  const secret = env.SNX_MEDIA_SERVER_SECRET;
  const mediaUrl = env.SNX_MEDIA_SERVER_URL;
  // LIVEKIT-001: LiveKit Cloud carries live video when its keys are set and no
  // self-hosted media server is configured. SNX_LIVE_PROVIDER = 'p2p' turns
  // both off (the app then uses direct connections, as before).
  const useLiveKit = !(secret && mediaUrl) && _lkConfigured(env);
  if (env.SNX_LIVE_PROVIDER === 'p2p' || (!(secret && mediaUrl) && !useLiveKit)) {
    return new Response(JSON.stringify({ error: 'SNX media server not configured (set SNX_MEDIA_SERVER_SECRET and SNX_MEDIA_SERVER_URL)' }),
      { status: 503, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
  }

  let body;
  try { body = await request.json(); } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON' }),
      { status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
  }

  const { roomName, participantName, canPublish = false } = body || {};
  if (!roomName || !participantName) {
    return new Response(JSON.stringify({ error: 'roomName and participantName are required' }),
      { status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
  }

  // participantName must equal the verified Firebase UID (prevent spoofing)
  if (participantName !== verifiedUid) {
    return new Response(JSON.stringify({ error: 'participantName must match authenticated uid' }),
      { status: 403, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
  }

  // GUESTBOX-001: the role comes from the database, never from the app.
  // Publishing is only for the room's host and for guests the host accepted.
  const room = await _snxLiveRoom(env, roomName);
  const actual = _snxLiveRoleIn(room, verifiedUid);
  if (!actual) {
    return new Response(JSON.stringify({ error: 'This live room is not live' }),
      { status: 404, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
  }
  if (canPublish && actual === 'viewer') {
    return new Response(JSON.stringify({ error: 'Not approved to publish in this room' }),
      { status: 403, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
  }
  const role = canPublish ? actual : 'viewer';

  const now = Math.floor(Date.now() / 1000);

  if (useLiveKit) {
    // LIVEKIT-001: a LiveKit pass for this room only. Viewers can only watch and
    // are hidden (other people don't get an event for every viewer); the host
    // and accepted guests may send camera + microphone. A guest's pass is only
    // good for joining within 10 minutes; removal is done on LiveKit by
    // /snx-live/remove-guest, which ends the guest's session there.
    const lkToken = await signLiveKitJwt(env.LIVEKIT_API_KEY, env.LIVEKIT_API_SECRET, {
      iss:  env.LIVEKIT_API_KEY,
      sub:  verifiedUid,
      nbf:  now - 10,
      iat:  now,
      exp:  now + (role === 'guest' ? 10 * 60 : 6 * 3600),
      metadata: JSON.stringify({ role }),
      video: {
        room:           roomName,
        roomJoin:       true,
        canSubscribe:   true,
        canPublish:     role !== 'viewer',
        canPublishData: false,
        ...(role !== 'viewer' ? { canPublishSources: ['camera', 'microphone'] } : {}),
        hidden:         role === 'viewer',
      },
    });
    return new Response(JSON.stringify({ token: lkToken, url: env.LIVEKIT_URL, role, provider: 'livekit' }),
      { status: 200, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
  }

  const payload = {
    uid:    verifiedUid,
    roomId: roomName,
    role,
    iat:    now,
    // A guest token is only good for joining soon after approval, so a guest
    // the host removed can't come back later with it. Host / viewer: 6 h.
    exp:    now + (role === 'guest' ? 10 * 60 : 6 * 3600),
  };

  const token = await _signSnxToken(secret, payload);

  return new Response(JSON.stringify({ token, url: mediaUrl, role, provider: 'mediasoup' }),
    { status: 200, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
}

// ── GET /snx-live/status — public: which media service lives use, and whether
// the LiveKit keys work (asks LiveKit for the room list). No secrets, no room
// names or counts are returned.
let _lkStatusCache = null;
async function handleSnxLiveStatus(request, env, cors, sec) {
  const H = mergeHeaders(cors, sec, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  if (request.method !== 'GET') return new Response(JSON.stringify({ error: 'Method not allowed' }), { status: 405, headers: H });
  if (_lkStatusCache && Date.now() - _lkStatusCache.at < (_lkStatusCache.body.keyWorks ? 600e3 : 60e3)) {
    return new Response(JSON.stringify(_lkStatusCache.body), { status: 200, headers: H });
  }
  const own = !!(env.SNX_MEDIA_SERVER_SECRET && env.SNX_MEDIA_SERVER_URL);
  const lk  = _lkConfigured(env);
  const body = {
    provider: env.SNX_LIVE_PROVIDER === 'p2p' ? 'p2p' : own ? 'mediasoup' : lk ? 'livekit' : 'p2p',
    livekitConfigured: lk,
    livekitHost: lk ? String(env.LIVEKIT_URL).replace(/^wss?:\/\//, '').replace(/\/.*$/, '') : null,
    keyWorks: false,
    replay: lk && _replayConfigured(env),     // REPLAY-001: live replays available
  };
  if (lk) {
    try {
      const r = await _lkRoomService(env, 'ListRooms', '', {});
      body.keyWorks = r.ok;
      if (!r.ok) body.keyError = 'LiveKit answered ' + r.status;
    } catch (e) { body.keyError = 'LiveKit unreachable'; }
  }
  _lkStatusCache = { at: Date.now(), body };
  return new Response(JSON.stringify(body), { status: 200, headers: H });
}

// ══════════════════════════════════════════════════════════════════════════════
//  MUX-001 — video uploads through Mux
//  The app asks for a Mux direct-upload link (POST /mux/upload), sends the
//  file straight to Mux, then asks how it is doing (GET /mux/upload/{id}).
//  Mux makes an adaptive stream plus an MP4 copy ("highest.mp4"); the post
//  stores the MP4 link, so every existing player keeps working, and the
//  app upgrades it to the adaptive stream where it can.
//  Secrets: MUX_TOKEN_ID, MUX_TOKEN_SECRET (a Mux access token with
//  Mux Video read + write). Without them /mux/upload answers 503 and the app
//  uploads to R2 as before. SNX_MUX = 'off' turns Mux off.
// ══════════════════════════════════════════════════════════════════════════════
const MUX_API = 'https://api.mux.com/video/v1';
const MUX_UPLOADS_PER_HOUR = 30;      // per user — keeps Mux costs in check
const MUX_KINDS = ['post', 'story', 'message'];
const _muxRate = new Map();           // fallback when the KV store is missing

function _muxConfigured(env) {
  return !!(env.MUX_TOKEN_ID && env.MUX_TOKEN_SECRET) && env.SNX_MUX !== 'off';
}
function _muxJson(body, status, cors, sec) {
  return new Response(JSON.stringify(body),
    { status, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }) });
}
async function _muxApi(env, method, path, body) {
  const r = await fetch(MUX_API + path, {
    method,
    headers: {
      'Authorization': 'Basic ' + btoa(env.MUX_TOKEN_ID + ':' + env.MUX_TOKEN_SECRET),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, data: j && j.data };
}
async function _muxRateOk(env, uid) {
  const hour = Math.floor(Date.now() / 3600e3);
  const key = 'mux:' + uid + ':' + hour;
  if (env.AI_RL && env.AI_RL.get) {
    try {
      const n = parseInt(await env.AI_RL.get(key) || '0', 10);
      if (n >= MUX_UPLOADS_PER_HOUR) return false;
      await env.AI_RL.put(key, String(n + 1), { expirationTtl: 7200 });
      return true;
    } catch (_) { /* fall through to memory */ }
  }
  const n = _muxRate.get(key) || 0;
  if (n >= MUX_UPLOADS_PER_HOUR) return false;
  _muxRate.set(key, n + 1);
  if (_muxRate.size > 5000) _muxRate.clear();
  return true;
}
function _muxOwner(passthrough) {
  try { const p = JSON.parse(passthrough || '{}'); return p && typeof p.uid === 'string' ? p.uid : null; }
  catch (_) { return null; }
}

// POST /mux/upload  { kind: 'post'|'story'|'message', size }
async function handleMuxUploadCreate(request, env, cors, sec) {
  if (request.method !== 'POST') return _muxJson({ error: 'Method not allowed' }, 405, cors, sec);
  let uid;
  try { uid = await _requireAuth(request, env); } catch (e) { return _muxJson({ error: e.message }, e.status || 401, cors, sec); }
  if (!_muxConfigured(env)) return _muxJson({ error: 'Mux not configured' }, 503, cors, sec);
  let body = {};
  try { body = await request.json(); } catch (_) {}
  const kind = MUX_KINDS.includes(body && body.kind) ? body.kind : 'post';
  const size = Number(body && body.size) || 0;
  if (size > MAX_SIZE_VIDEO) return _muxJson({ error: 'Video too large' }, 413, cors, sec);
  if (!(await _muxRateOk(env, uid))) return _muxJson({ error: 'Too many video uploads — try again later' }, 429, cors, sec);

  const r = await _muxApi(env, 'POST', '/uploads', {
    cors_origin: cors['Access-Control-Allow-Origin'] || ALLOWED_ORIGINS[0],
    timeout: 3600,
    new_asset_settings: {
      playback_policies: ['public'],
      video_quality: 'basic',
      max_resolution_tier: '1080p',
      static_renditions: [{ resolution: 'highest' }],
      passthrough: JSON.stringify({ uid, kind }),
    },
  }).catch(() => ({ ok: false, status: 502 }));
  if (!r.ok || !r.data || !r.data.url || !r.data.id) {
    return _muxJson({ error: 'Mux could not start the upload (' + r.status + ')' }, 502, cors, sec);
  }
  return _muxJson({ uploadId: r.data.id, url: r.data.url }, 200, cors, sec);
}

// GET /mux/upload/{id} — only the person who started the upload may ask.
async function handleMuxUploadCheck(request, env, cors, sec, uploadId) {
  if (request.method !== 'GET') return _muxJson({ error: 'Method not allowed' }, 405, cors, sec);
  let uid;
  try { uid = await _requireAuth(request, env); } catch (e) { return _muxJson({ error: e.message }, e.status || 401, cors, sec); }
  if (!_muxConfigured(env)) return _muxJson({ error: 'Mux not configured' }, 503, cors, sec);
  const up = await _muxApi(env, 'GET', '/uploads/' + uploadId).catch(() => ({ ok: false, status: 502 }));
  if (!up.ok || !up.data) return _muxJson({ error: 'Upload not found' }, up.status === 404 ? 404 : 502, cors, sec);
  const owner = _muxOwner(up.data.new_asset_settings && up.data.new_asset_settings.passthrough);
  if (owner !== uid) return _muxJson({ error: 'Not your upload' }, 403, cors, sec);

  const out = { uploadId, state: 'uploading' };
  if (['errored', 'cancelled', 'timed_out'].includes(up.data.status)) {
    out.state = 'errored'; out.reason = up.data.status;
    return _muxJson(out, 200, cors, sec);
  }
  if (!up.data.asset_id) return _muxJson(out, 200, cors, sec);

  const as = await _muxApi(env, 'GET', '/assets/' + up.data.asset_id).catch(() => ({ ok: false, status: 502 }));
  if (!as.ok || !as.data) { out.state = 'processing'; return _muxJson(out, 200, cors, sec); }
  const a = as.data;
  const pb = (a.playback_ids || []).find(p => p.policy === 'public');
  out.assetId = a.id;
  if (a.status === 'errored') { out.state = 'errored'; out.reason = 'processing'; return _muxJson(out, 200, cors, sec); }
  if (pb) {
    out.playbackId = pb.id;
    out.mp4Url    = 'https://stream.mux.com/' + pb.id + '/highest.mp4';
    out.hlsUrl    = 'https://stream.mux.com/' + pb.id + '.m3u8';
    out.posterUrl = 'https://image.mux.com/' + pb.id + '/thumbnail.webp?width=640';
  }
  const files = (a.static_renditions && a.static_renditions.files) || [];
  const mp4 = files.find(f => f && (f.name === 'highest.mp4' || f.resolution === 'highest'));
  out.mp4Ready = !!(mp4 && mp4.status === 'ready');
  if (a.duration) out.duration = a.duration;
  if (a.aspect_ratio) out.aspect = a.aspect_ratio;
  out.state = a.status === 'ready' ? (out.mp4Ready ? 'ready' : 'playable') : 'processing';
  return _muxJson(out, 200, cors, sec);
}

// GET /mux/status — public: is Mux set up and does the key work. No secrets.
let _muxStatusCache = null;
async function handleMuxStatus(request, env, cors, sec) {
  if (request.method !== 'GET') return _muxJson({ error: 'Method not allowed' }, 405, cors, sec);
  if (_muxStatusCache && Date.now() - _muxStatusCache.at < (_muxStatusCache.body.keyWorks ? 600e3 : 60e3)) {
    return _muxJson(_muxStatusCache.body, 200, cors, sec);
  }
  const body = {
    configured: _muxConfigured(env),
    namesChecked: ['MUX_TOKEN_ID', 'MUX_TOKEN_SECRET'].map(n => ({ name: n, present: !!env[n] })),
    keyWorks: false,
  };
  if (body.configured) {
    try {
      const r = await _muxApi(env, 'GET', '/assets?limit=1');
      body.keyWorks = r.ok;
      if (!r.ok) body.keyError = 'Mux answered ' + r.status;
    } catch (_) { body.keyError = 'Mux unreachable'; }
  }
  _muxStatusCache = { at: Date.now(), body };
  return _muxJson(body, 200, cors, sec);
}

// ══════════════════════════════════════════════════════════════════════════════
//  REPLAY-001 — live replays
//  The host turns on "Save replay"; LiveKit's recorder (egress) records the
//  room (host + guest boxes) as one MP4 straight into the R2 bucket at
//  replays/{hostUid}/{roomId}-{time}.mp4, served by this worker like every
//  other R2 file. After the live the host posts it or throws it away.
//  Needs secrets R2_S3_ACCESS_KEY_ID + R2_S3_SECRET_ACCESS_KEY (an R2 API
//  token with write access to the bucket) and CLOUDFLARE_ACCOUNT_ID.
//  Bucket name: R2_BUCKET_NAME (default 'legend'). SNX_REPLAY = 'off' turns
//  it off. Only the room's host (from the database) can use these.
// ══════════════════════════════════════════════════════════════════════════════
const REPLAY_MAX_PER_DAY = 10;            // recordings started per host per day
const _replayMem = new Map();             // fallback store when KV is missing
const _EGRESS_STATUS = ['EGRESS_STARTING', 'EGRESS_ACTIVE', 'EGRESS_ENDING', 'EGRESS_COMPLETE', 'EGRESS_FAILED', 'EGRESS_ABORTED', 'EGRESS_LIMIT_REACHED'];

function _replayConfigured(env) {
  return !!(env.R2_S3_ACCESS_KEY_ID && env.R2_S3_SECRET_ACCESS_KEY && env.CLOUDFLARE_ACCOUNT_ID && env.BUCKET) && env.SNX_REPLAY !== 'off';
}
function _replayJson(body, status, cors, sec) {
  return new Response(JSON.stringify(body),
    { status, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }) });
}
async function _replayGet(env, k) {
  if (env.AI_RL && env.AI_RL.get) { try { const v = await env.AI_RL.get(k); return v ? JSON.parse(v) : null; } catch (_) {} }
  return _replayMem.get(k) || null;
}
async function _replayPut(env, k, v, ttl) {
  if (env.AI_RL && env.AI_RL.put) { try { await env.AI_RL.put(k, JSON.stringify(v), { expirationTtl: ttl || 172800 }); return; } catch (_) {} }
  _replayMem.set(k, v);
}
async function _replayDel(env, k) {
  if (env.AI_RL && env.AI_RL.delete) { try { await env.AI_RL.delete(k); } catch (_) {} }
  _replayMem.delete(k);
}
async function _lkEgress(env, method, body) {
  const now = Math.floor(Date.now() / 1000);
  const jwt = await signLiveKitJwt(env.LIVEKIT_API_KEY, env.LIVEKIT_API_SECRET, {
    iss: env.LIVEKIT_API_KEY, sub: 'snx-worker', nbf: now - 10, exp: now + 60,
    video: { roomRecord: true },
  });
  const base = String(env.LIVEKIT_URL).replace(/^wss:/, 'https:').replace(/^ws:/, 'http:').replace(/\/+$/, '');
  const r = await fetch(base + '/twirp/livekit.Egress/' + method, {
    method: 'POST',
    headers: { 'Authorization': 'Bearer ' + jwt, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, data: j };
}
function _egressStatus(x) {
  const v = x && x.status;
  return typeof v === 'number' ? (_EGRESS_STATUS[v] || String(v)) : (v || 'EGRESS_STARTING');
}
// Body { roomName } + host check. Returns { uid, roomName, room } or a Response.
async function _replayHost(request, env, cors, sec, needLive) {
  let uid;
  try { uid = await _requireAuth(request, env); } catch (e) { return _replayJson({ error: e.message }, e.status || 401, cors, sec); }
  let roomName = '';
  if (request.method === 'GET') roomName = new URL(request.url).searchParams.get('room') || '';
  else { try { roomName = ((await request.json()) || {}).roomName || ''; } catch (_) {} }
  if (!SNX_ROOM_NAME_RE.test(roomName)) return _replayJson({ error: 'roomName is required' }, 400, cors, sec);
  const room = await _snxLiveRoom(env, roomName);
  if (!room || room.hostId !== uid) return _replayJson({ error: 'Only the host can do this' }, 403, cors, sec);
  if (needLive && room.status !== 'live') return _replayJson({ error: 'This live is not live' }, 409, cors, sec);
  return { uid, roomName, room };
}

// POST /snx-live/record/start { roomName }
async function handleReplayStart(request, env, cors, sec) {
  if (request.method !== 'POST') return _replayJson({ error: 'Method not allowed' }, 405, cors, sec);
  const h = await _replayHost(request, env, cors, sec, true);
  if (h instanceof Response) return h;
  if (!_lkConfigured(env) || !_replayConfigured(env)) return _replayJson({ error: 'Replays are not set up' }, 503, cors, sec);
  const recKey = 'replay:' + h.roomName;
  const existing = await _replayGet(env, recKey);
  if (existing && existing.egressId) return _replayJson({ recording: true, already: true }, 200, cors, sec);

  const day = Math.floor(Date.now() / 86400e3);
  const quotaKey = 'replayq:' + h.uid + ':' + day;
  const used = (await _replayGet(env, quotaKey)) || 0;
  if (used >= REPLAY_MAX_PER_DAY) return _replayJson({ error: 'Replay limit reached for today' }, 429, cors, sec);

  const key = 'replays/' + h.uid + '/' + h.roomName + '-' + Date.now() + '.mp4';
  const r = await _lkEgress(env, 'StartRoomCompositeEgress', {
    room_name: h.roomName,
    layout: 'grid',
    file_outputs: [{
      file_type: 'MP4',
      filepath: key,
      disable_manifest: true,
      s3: {
        access_key: env.R2_S3_ACCESS_KEY_ID,
        secret: env.R2_S3_SECRET_ACCESS_KEY,
        region: 'auto',
        endpoint: 'https://' + env.CLOUDFLARE_ACCOUNT_ID + '.r2.cloudflarestorage.com',
        bucket: env.R2_BUCKET_NAME || 'legend',
        force_path_style: true,
      },
    }],
  }).catch(() => ({ ok: false, status: 502, data: {} }));
  const egressId = r.data && (r.data.egress_id || r.data.egressId);
  if (!r.ok || !egressId) {
    return _replayJson({ error: 'Recording could not start (' + r.status + ')' }, 502, cors, sec);
  }
  await _replayPut(env, recKey, { egressId, key, uid: h.uid, startedAt: Date.now() });
  await _replayPut(env, quotaKey, used + 1, 90000);
  return _replayJson({ recording: true }, 200, cors, sec);
}

// POST /snx-live/record/stop { roomName }
async function handleReplayStop(request, env, cors, sec) {
  if (request.method !== 'POST') return _replayJson({ error: 'Method not allowed' }, 405, cors, sec);
  const h = await _replayHost(request, env, cors, sec, false);
  if (h instanceof Response) return h;
  const rec = await _replayGet(env, 'replay:' + h.roomName);
  if (!rec || !rec.egressId) return _replayJson({ error: 'Not recording' }, 404, cors, sec);
  if (!_lkConfigured(env)) return _replayJson({ error: 'LiveKit not configured' }, 503, cors, sec);
  const r = await _lkEgress(env, 'StopEgress', { egress_id: rec.egressId }).catch(() => ({ ok: false, status: 502 }));
  // already finished counts as stopped
  return _replayJson({ stopped: r.ok || r.status === 412 || r.status === 400 }, 200, cors, sec);
}

// GET /snx-live/replay?room=X — recording | processing | ready | failed | none
async function handleReplayCheck(request, env, cors, sec) {
  if (request.method !== 'GET') return _replayJson({ error: 'Method not allowed' }, 405, cors, sec);
  const h = await _replayHost(request, env, cors, sec, false);
  if (h instanceof Response) return h;
  const rec = await _replayGet(env, 'replay:' + h.roomName);
  if (!rec || !rec.egressId) return _replayJson({ state: 'none' }, 200, cors, sec);
  let st = 'EGRESS_ACTIVE', info = null;
  if (_lkConfigured(env)) {
    const r = await _lkEgress(env, 'ListEgress', { egress_id: rec.egressId }).catch(() => ({ ok: false }));
    info = r.ok && r.data && r.data.items && r.data.items[0];
    if (info) st = _egressStatus(info);
  }
  const out = { state: 'processing' };
  if (st === 'EGRESS_STARTING' || st === 'EGRESS_ACTIVE') out.state = 'recording';
  if (st === 'EGRESS_FAILED' || st === 'EGRESS_ABORTED') { out.state = 'failed'; out.reason = (info && info.error) ? String(info.error).slice(0, 120) : st; }
  if (st === 'EGRESS_COMPLETE' || st === 'EGRESS_LIMIT_REACHED') {
    const head = await env.BUCKET.head(rec.key).catch(() => null);
    if (head && head.size > 0) {
      out.state = 'ready';
      out.url = new URL(request.url).origin + '/' + rec.key;
      out.size = head.size;
      const fr = info && (info.file_results || info.fileResults || [])[0];
      const ns = fr && Number(fr.duration);
      if (ns) out.duration = Math.round(ns / 1e9);
    } else {
      out.state = 'failed'; out.reason = 'no file';
    }
  }
  return _replayJson(out, 200, cors, sec);
}

// POST /snx-live/replay/discard { roomName } — host throws the replay away.
async function handleReplayDiscard(request, env, cors, sec) {
  if (request.method !== 'POST') return _replayJson({ error: 'Method not allowed' }, 405, cors, sec);
  const h = await _replayHost(request, env, cors, sec, false);
  if (h instanceof Response) return h;
  const rec = await _replayGet(env, 'replay:' + h.roomName);
  if (!rec || !rec.key) return _replayJson({ discarded: true }, 200, cors, sec);
  if (!rec.key.startsWith('replays/' + h.uid + '/')) return _replayJson({ error: 'Forbidden' }, 403, cors, sec);
  try { await env.BUCKET.delete(rec.key); } catch (_) {}
  await _replayDel(env, 'replay:' + h.roomName);
  return _replayJson({ discarded: true }, 200, cors, sec);
}

// ── LIVEKIT-001: LiveKit Cloud helpers ───────────────────────────────────────
function _lkConfigured(env) {
  return !!(env.LIVEKIT_API_KEY && env.LIVEKIT_API_SECRET && /^wss?:\/\//.test(env.LIVEKIT_URL || ''));
}
// Server-side LiveKit API (RoomService) with a short admin pass for one room.
async function _lkRoomService(env, method, room, body) {
  const now = Math.floor(Date.now() / 1000);
  const jwt = await signLiveKitJwt(env.LIVEKIT_API_KEY, env.LIVEKIT_API_SECRET, {
    iss: env.LIVEKIT_API_KEY, sub: 'snx-worker', nbf: now - 10, exp: now + 60,
    video: room ? { room, roomAdmin: true } : { roomList: true },
  });
  const base = String(env.LIVEKIT_URL).replace(/^wss:/, 'https:').replace(/^ws:/, 'http:').replace(/\/+$/, '');
  return fetch(base + '/twirp/livekit.RoomService/' + method, {
    method: 'POST',
    headers: { 'Authorization': 'Bearer ' + jwt, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

// ── POST /snx-live/remove-guest ───────────────────────────────────────────────
// Host removes a guest from the stage.  Proxied to the media server so the
// server can close their transport.  Also fires a hostEnded signal for the guest.
// Body: { roomName, guestUid }
async function handleSnxLiveRemoveGuest(request, env, cors, sec) {
  if (request.method !== 'POST') {
    return new Response('Method not allowed', { status: 405, headers: mergeHeaders(cors, sec) });
  }
  let verifiedUid;
  try { verifiedUid = await _requireAuth(request, env); } catch (e) {
    return new Response(JSON.stringify({ error: e.message }),
      { status: e.status || 401, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
  }

  let body;
  try { body = await request.json(); } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON' }),
      { status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
  }

  const { roomName, guestUid } = body || {};
  if (!roomName || !guestUid) {
    return new Response(JSON.stringify({ error: 'roomName and guestUid are required' }),
      { status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
  }

  // Verify caller is the host of this room (GUESTBOX-001: from the database;
  // previously this passed whenever KV was missing or unreadable)
  const room = await _snxLiveRoom(env, roomName);
  if (_snxLiveRoleIn(room, verifiedUid) !== 'host') {
    return new Response(JSON.stringify({ error: 'Forbidden: only the host can remove guests' }),
      { status: 403, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
  }

  if (guestUid === room.hostId) {
    return new Response(JSON.stringify({ error: 'The host cannot remove themselves' }),
      { status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
  }

  // LIVEKIT-001: end the guest's LiveKit session, so a removed guest can't keep
  // sending video with a session that is already open. Not being in the room
  // (already left) counts as removed.
  let livekit = null;
  if (_lkConfigured(env) && env.SNX_LIVE_PROVIDER !== 'p2p' && SNX_ROOM_NAME_RE.test(guestUid)) {
    try {
      const r = await _lkRoomService(env, 'RemoveParticipant', roomName, { room: roomName, identity: guestUid });
      livekit = r.ok ? 'removed' : (r.status === 404 ? 'not-in-room' : 'error ' + r.status);
    } catch (e) { livekit = 'error'; }
  }

  // The media server is notified via HOST_REMOVE_GUEST WebSocket message, which is
  // sent from the host's own browser connection.
  return new Response(JSON.stringify({ removed: true, guestUid, livekit }),
    { status: 200, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
}

// ── GET /snx-live/turn ────────────────────────────────────────────────────────
// Issues short-lived coturn TURN credentials using the HMAC-time-limited method.
// The coturn config must have:  use-auth-secret=yes
//                               static-auth-secret=<SNX_TURN_SECRET value>
// Returns: { iceServers: [{ urls, username, credential }] }
async function handleSnxLiveTurn(request, env, cors, sec) {
  let uid;
  try { uid = await _requireAuth(request, env); } catch (e) {
    return new Response(JSON.stringify({ error: e.message }),
      { status: e.status || 401, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
  }

  const turnSecret = env.SNX_TURN_SECRET;
  const turnHost   = env.COTURN_HOST || '';
  const turnPort   = env.COTURN_PORT || '3478';
  const turnTlsPort = env.COTURN_TLS_PORT || '5349';

  if (!turnSecret || !turnHost) {
    // Graceful degradation — return empty iceServers; STUN-only fallback applies
    console.warn('[SNX-TURN] SNX_TURN_SECRET or COTURN_HOST not configured — returning empty TURN list');
    return new Response(JSON.stringify({ iceServers: [] }),
      { status: 200, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json', 'Cache-Control': 'private, max-age=0' }) });
  }

  // TURN credential TTL: 24 hours (coturn default is 24 h for time-limited credentials)
  const ttl       = 86400;
  const timestamp = Math.floor(Date.now() / 1000) + ttl;
  const username  = timestamp + ':' + uid;

  // HMAC-SHA1(username, turnSecret) → base64. coturn's time-limited (REST API)
  // credentials are SHA-1; SHA-256 passwords are rejected (LIVE-RELAY-001).
  const enc = new TextEncoder();
  const key  = await crypto.subtle.importKey(
    'raw', enc.encode(turnSecret), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']
  );
  const sigBuf    = await crypto.subtle.sign('HMAC', key, enc.encode(username));
  const credential = btoa(String.fromCharCode(...new Uint8Array(sigBuf)));

  const iceServers = [
    {
      urls:       'stun:' + turnHost + ':' + turnPort,
    },
    {
      urls:       'turn:' + turnHost + ':' + turnPort,
      username,
      credential,
    },
    {
      urls:       'turn:' + turnHost + ':' + turnPort + '?transport=tcp',
      username,
      credential,
    },
    {
      urls:       'turns:' + turnHost + ':' + turnTlsPort + '?transport=tcp',
      username,
      credential,
    },
  ];

  return new Response(JSON.stringify({ iceServers }),
    {
      status: 200,
      headers: mergeHeaders(cors, sec, {
        'Content-Type':  'application/json',
        // Client can cache for (TTL - 60s) so it doesn't use credentials right before expiry
        'Cache-Control': 'private, max-age=' + (ttl - 60),
      }),
    }
  );
}

// ══════════════════════════════════════════════════════════════════════════════
//  DEPRECATED LiveKit routes — kept for emergency rollback ONLY.
//  These will be removed once the self-hosted SNX media server is verified.
//  DO NOT use these in production — they depend on LiveKit Cloud.
// ══════════════════════════════════════════════════════════════════════════════

// ── LiveKit room creator ──────────────────────────────────────────────────────
// POST /livekit-room   body: { roomName }
// Creates the room on the LiveKit server so participants can join it.
// DEPRECATED — use POST /snx-live/room instead.
async function handleLiveKitRoom(request, env, cors, sec) {
  if (request.method !== 'POST') {
    return new Response('Method not allowed', { status: 405, headers: mergeHeaders(cors, sec) });
  }

  // Require a valid Firebase ID token — unauthenticated callers get 401.
  try { await _requireAuth(request, env); } catch (e) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), {
      status: 401,
      headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  const apiKey    = env.LIVEKIT_API_KEY;
  const apiSecret = env.LIVEKIT_API_SECRET;
  const livekitUrl = (env.LIVEKIT_URL || '')
    .replace('wss://', 'https://')
    .replace('ws://',  'http://');

  if (!apiKey || !apiSecret) {
    return new Response(JSON.stringify({ error: 'LiveKit credentials not configured' }), {
      status: 500,
      headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  let body;
  try { body = await request.json(); }
  catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON body' }), {
      status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  const { roomName } = body;
  if (!roomName) {
    return new Response(JSON.stringify({ error: 'roomName is required' }), {
      status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  // Mint an admin JWT (roomCreate grant) to call the LiveKit REST API
  const now = Math.floor(Date.now() / 1000);
  const adminToken = await signLiveKitJwt(apiKey, apiSecret, {
    iss: apiKey, sub: 'server', iat: now, exp: now + 60, nbf: now,
    video: { roomCreate: true },
  });

  // Call LiveKit REST API — CreateRoom (Twirp/JSON)
  let lkResp;
  try {
    lkResp = await fetch(`${livekitUrl}/twirp/livekit.RoomService/CreateRoom`, {
      method:  'POST',
      headers: {
        'Content-Type':  'application/json',
        'Authorization': `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        name:              roomName,
        empty_timeout:     300,   // close room 5 min after last participant leaves
        max_participants:  500,
      }),
    });
  } catch (e) {
    return new Response(JSON.stringify({ error: 'LiveKit API unreachable: ' + e.message }), {
      status: 502, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  const lkBody = await lkResp.text();
  if (!lkResp.ok) {
    return new Response(JSON.stringify({ error: 'LiveKit room creation failed: ' + lkBody }), {
      status: lkResp.status, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  return new Response(JSON.stringify({ roomName, created: true }), {
    status: 200,
    headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
  });
}

// ── LiveKit JWT token generator ───────────────────────────────────────────────
// Signs an access token using the LiveKit API key + secret stored as Worker secrets.
// POST /livekit-token   body: { roomName, participantName, canPublish }
async function handleLiveKitToken(request, env, cors, sec) {
  if (request.method !== 'POST') {
    return new Response('Method not allowed', { status: 405, headers: mergeHeaders(cors, sec) });
  }

  // Require a valid Firebase ID token — unauthenticated callers get 401.
  try { await _requireAuth(request, env); } catch (e) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), {
      status: 401,
      headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  const apiKey    = env.LIVEKIT_API_KEY;
  const apiSecret = env.LIVEKIT_API_SECRET;

  if (!apiKey || !apiSecret) {
    return new Response(JSON.stringify({ error: 'LiveKit credentials not configured' }), {
      status: 500,
      headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  let body;
  try { body = await request.json(); }
  catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON body' }), {
      status: 400,
      headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  const { roomName, participantName, canPublish = false } = body;
  if (!roomName || !participantName) {
    return new Response(JSON.stringify({ error: 'roomName and participantName are required' }), {
      status: 400,
      headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  // Build LiveKit access token using shared JWT signer
  const now = Math.floor(Date.now() / 1000);
  const token = await signLiveKitJwt(apiKey, apiSecret, {
    iss:  apiKey,
    sub:  participantName,
    iat:  now,
    exp:  now + 6 * 3600,
    nbf:  now,
    name: participantName,
    video: {
      room:           roomName,
      roomJoin:       true,
      canPublish,
      canSubscribe:   true,
      canPublishData: true,
    },
  });

  return new Response(JSON.stringify({ token, url: env.LIVEKIT_URL }), {
    status: 200,
    headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
  });
}

// ── Firebase ID token verifier ────────────────────────────────────────────────
// Calls the Google Identity Toolkit getAccountInfo endpoint to verify a Firebase
// ID token and extract the user's UID.  Returns the verified UID string on success,
// throws a 401/502 error on failure.
async function _fbVerifyToken(env, idToken) {
  const tokenRes = await fetch(
    `https://www.googleapis.com/identitytoolkit/v3/relyingparty/getAccountInfo?key=${env.FIREBASE_WEB_API_KEY}`,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken }) }
  ).catch(() => null);
  if (!tokenRes) throw Object.assign(new Error('Token verification service unreachable'), { status: 502 });
  const tokenData = await tokenRes.json().catch(() => ({}));
  if (!tokenRes.ok || !tokenData.users?.[0]?.localId) {
    const msg = tokenData?.error?.message || 'Invalid or expired token';
    throw Object.assign(new Error('Unauthorized: ' + msg), { status: 401 });
  }
  return tokenData.users[0].localId;
}

// ── Auth helper: extract + verify Bearer token from Authorization header ──────
// Returns uid (string) on success, throws on failure.
// Endpoints that need authentication call this before processing.
async function _requireAuth(request, env) {
  const authHeader = request.headers.get('Authorization') || '';
  const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!idToken) throw Object.assign(new Error('Authentication required'), { status: 401 });
  if (!env.FIREBASE_WEB_API_KEY) throw Object.assign(new Error('Auth service not configured'), { status: 503 });
  const uid = await _fbVerifyToken(env, idToken);
  return uid;
}

// ── Resumable / chunked upload ────────────────────────────────────────────────
//
//  Phase 1 — POST /upload-chunk
//    Authorization: Bearer <firebase-id-token>
//    FormData: { uploadId, chunkIndex, totalChunks, chunk(File) }
//    Stores each chunk as a temporary R2 object at:
//      _tmp/{verifiedUid}/{uploadId}/chunk_{chunkIndex}
//    The UID is derived from the verified Firebase token — never trusted from the body.
//    Returns { ok: true }
//
//  Phase 2 — POST /upload-complete
//    Authorization: Bearer <firebase-id-token>
//    FormData: { uploadId, totalChunks, key, fileName, fileType, fileSize }
//    Reads all chunks from R2 in order, assembles via R2 Multipart Upload
//    (avoids loading entire file into Worker memory), stores final object at `key`,
//    deletes temp chunk objects, returns { url, key }.
//
// This lets the client implement retry-per-chunk for mobile/slow connections.

async function handleUploadChunk(request, env, cors, sec) {
  if (request.method !== 'POST') {
    return new Response('Method not allowed', { status: 405, headers: mergeHeaders(cors, sec) });
  }

  // ── Verify Firebase ID token ──────────────────────────────────────────────
  let verifiedUid;
  try { verifiedUid = await _requireAuth(request, env); }
  catch (e) {
    return new Response(JSON.stringify({ error: e.message }), {
      status: e.status || 401, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  let fd;
  try { fd = await request.formData(); }
  catch (e) {
    return new Response(JSON.stringify({ error: 'Invalid form data: ' + e.message }), {
      status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  const uploadId    = (fd.get('uploadId')    || '').replace(/[^a-zA-Z0-9_-]/g, '');
  const chunkIndex  = parseInt(fd.get('chunkIndex')  || '0', 10);
  const totalChunks = parseInt(fd.get('totalChunks') || '1', 10);
  const chunk       = fd.get('chunk');

  if (!uploadId || !chunk || typeof chunk === 'string') {
    return new Response(JSON.stringify({ error: 'uploadId and chunk are required' }), {
      status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }
  if (chunkIndex < 0 || chunkIndex >= totalChunks) {
    return new Response(JSON.stringify({ error: 'Invalid chunkIndex' }), {
      status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  const buffer = await chunk.arrayBuffer();
  if (buffer.byteLength > 50 * 1024 * 1024) { // 50 MB max per chunk
    return new Response(JSON.stringify({ error: 'Chunk too large (max 50 MB)' }), {
      status: 413, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  // Key scoped to authenticated UID — prevents cross-user chunk injection
  const tmpKey = `_tmp/${verifiedUid}/${uploadId}/chunk_${String(chunkIndex).padStart(6, '0')}`;
  try {
    await env.BUCKET.put(tmpKey, buffer, {
      customMetadata: { uploaderUid: verifiedUid, chunkIndex: String(chunkIndex) }
    });
  } catch (e) {
    return new Response(JSON.stringify({ error: 'R2 chunk store failed: ' + e.message }), {
      status: 500, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  return new Response(JSON.stringify({ ok: true, chunkIndex }), {
    status: 200, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
  });
}

async function handleUploadComplete(request, env, cors, sec) {
  if (request.method !== 'POST') {
    return new Response('Method not allowed', { status: 405, headers: mergeHeaders(cors, sec) });
  }

  // ── Verify Firebase ID token ──────────────────────────────────────────────
  let verifiedUid;
  try { verifiedUid = await _requireAuth(request, env); }
  catch (e) {
    return new Response(JSON.stringify({ error: e.message }), {
      status: e.status || 401, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  let fd;
  try { fd = await request.formData(); }
  catch (e) {
    return new Response(JSON.stringify({ error: 'Invalid form data: ' + e.message }), {
      status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  const uploadId    = (fd.get('uploadId')    || '').replace(/[^a-zA-Z0-9_-]/g, '');
  const totalChunks = parseInt(fd.get('totalChunks') || '1', 10);
  const fileName    = fd.get('fileName')    || 'upload';
  let   fileType    = fd.get('fileType')    || 'application/octet-stream';
  const fileSize    = parseInt(fd.get('fileSize') || '0', 10);

  // Derive the final key server-side from the verified UID — never accept it from the client
  const ext      = (fileName.split('.').pop() || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '');
  const finalKey = (fd.get('key') || '').replace(/\.\./g, '') || `${verifiedUid}/${Date.now()}-${Math.random().toString(16).slice(2)}.${ext}`;

  // Enforce: the final key must start with the authenticated user's UID namespace.
  // All organised upload paths are allowed; the user's raw UID prefix is the fallback.
  const allowedPrefixes = [
    `${verifiedUid}/`,
    `profiles/${verifiedUid}/`,
    `videos/${verifiedUid}/`,
    `music/${verifiedUid}/`,
    `posts/${verifiedUid}/`,
    `radio/${verifiedUid}/`,
    `themes/${verifiedUid}/`,
    `users/${verifiedUid}/`,
    `submissions/${verifiedUid}/`,
  ];
  if (!allowedPrefixes.some(p => finalKey.startsWith(p))) {
    return new Response(JSON.stringify({ error: 'Forbidden: key does not belong to your account' }), {
      status: 403, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  if (!uploadId || totalChunks < 1) {
    return new Response(JSON.stringify({ error: 'uploadId and totalChunks are required' }), {
      status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  // Validate total assembled size
  const sizeLimit = fileType.startsWith('image/') ? MAX_SIZE_IMAGE
                  : fileType.startsWith('video/') ? MAX_SIZE_VIDEO
                  : MAX_SIZE_AUDIO;
  if (fileSize > sizeLimit) {
    const limitMB = Math.round(sizeLimit / 1024 / 1024);
    return new Response(JSON.stringify({ error: `File too large (max ${limitMB} MB for this type)` }), {
      status: 413, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  // Validate MIME
  const extMime = mimeFromExt(fileName);
  if (!fileType || fileType === 'application/octet-stream') fileType = extMime || fileType;
  else if (extMime && fileType.startsWith('video/') && extMime.startsWith('audio/')) fileType = extMime;
  if (!isAllowedType(fileType)) {
    return new Response(JSON.stringify({ error: `File type not supported: ${fileType}` }), {
      status: 415, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  const cleanMime = fileType.split(';')[0].trim();

  // ── Assemble chunks via R2 Multipart Upload (memory-efficient) ──────────────
  // Creates an MPU, streams each temp chunk as a part, then completes —
  // avoids loading the entire file into Worker memory as a single Uint8Array.
  let mpuUpload;
  try {
    mpuUpload = await env.BUCKET.createMultipartUpload(finalKey, {
      httpMetadata:   { contentType: cleanMime },
      customMetadata: { uploaderUid: verifiedUid, originalName: fileName },
    });
  } catch (e) {
    return new Response(JSON.stringify({ error: 'Failed to start assembly: ' + e.message }), {
      status: 500, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  const uploadedParts = [];
  for (let i = 0; i < totalChunks; i++) {
    const tmpKey = `_tmp/${verifiedUid}/${uploadId}/chunk_${String(i).padStart(6, '0')}`;
    let obj;
    try { obj = await env.BUCKET.get(tmpKey); }
    catch (e) {
      await mpuUpload.abort().catch(() => {});
      return new Response(JSON.stringify({ error: `Failed to read chunk ${i}: ` + e.message }), {
        status: 500, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
      });
    }
    if (!obj) {
      await mpuUpload.abort().catch(() => {});
      return new Response(JSON.stringify({ error: `Chunk ${i} not found — upload may have expired` }), {
        status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
      });
    }
    let part;
    try {
      part = await mpuUpload.uploadPart(i + 1, obj.body);
    } catch (e) {
      await mpuUpload.abort().catch(() => {});
      return new Response(JSON.stringify({ error: `Failed to assemble chunk ${i}: ` + e.message }), {
        status: 500, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
      });
    }
    uploadedParts.push({ partNumber: part.partNumber, etag: part.etag });
  }

  try {
    await mpuUpload.complete(uploadedParts);
  } catch (e) {
    await mpuUpload.abort().catch(() => {});
    return new Response(JSON.stringify({ error: 'R2 assembly completion failed: ' + e.message }), {
      status: 500, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  // Clean up temp chunks (best-effort — do not fail the response if this fails)
  for (let i = 0; i < totalChunks; i++) {
    const tmpKey = `_tmp/${verifiedUid}/${uploadId}/chunk_${String(i).padStart(6, '0')}`;
    env.BUCKET.delete(tmpKey).catch(() => {});
  }

  const publicUrl = `https://yellow-term-11e6.nthntjrn.workers.dev/${finalKey}`;
  return new Response(JSON.stringify({ url: publicUrl, key: finalKey }), {
    status: 200, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
  });
}

// ═══════════════════════════════════════════════════════════════════════════════
//  SHADOW FIRE LIVE — VIDEO UPLOAD HANDLERS
//
//  Routes (SFL video upload pipeline — shares this worker with SNS):
//    GET  /upload-health         — health/capability check (r2, stream configured?)
//    POST /stream/upload-url     — Cloudflare Stream direct-upload URL
//    GET  /stream/status         — Cloudflare Stream processing status
//    POST /stream/delete         — Cloudflare Stream video delete (auth-verified)
//    POST /r2/delete             — R2 video file delete (auth-verified, owner-scoped)
//    POST /mpu/create            — R2 multipart upload: create
//    POST /mpu/presign           — R2 multipart upload: presigned part URL
//    POST /mpu/part              — R2 multipart upload: upload one part (proxy)
//    POST /mpu/complete          — R2 multipart upload: complete
//    POST /mpu/abort             — R2 multipart upload: abort
//
//  These routes are used exclusively by Shadow Fire Live (sfl-upload.html).
//  All SNS routes (LiveKit, media upload, music) are unaffected.
// ═══════════════════════════════════════════════════════════════════════════════

// ── R2 Multipart Upload — video upload without loading file into Worker memory ─
//
//   POST /mpu/create    → BUCKET.createMultipartUpload()  → { r2UploadId, key }
//   POST /mpu/part      → BUCKET.resumeMultipartUpload().uploadPart(stream)  → { partNumber, etag }
//   POST /mpu/presign   → signed URL for PUT directly to R2 (bypasses Worker CPU)
//   POST /mpu/complete  → BUCKET.resumeMultipartUpload().complete(parts)     → { url, key }
//   POST /mpu/abort     → BUCKET.resumeMultipartUpload().abort()
//
// Minimum part size enforced by R2: 5 MiB (except final part).

async function handleMpuCreate(request, env, cors, sec) {
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  // ── Verify Firebase ID token ──────────────────────────────────────────────
  let uid;
  try { uid = await _requireAuth(request, env); }
  catch (e) {
    return new Response(JSON.stringify({ error: e.message }), {
      status: e.status || 401, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  let body;
  try { body = await request.json(); }
  catch(e) {
    return new Response(JSON.stringify({ error: 'Invalid JSON' }), {
      status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  const fileName = (body.fileName || 'upload').slice(0, 200);
  let   fileType =  body.fileType || 'application/octet-stream';
  const fileSize = parseInt(body.fileSize || '0', 10);

  const extMime = mimeFromExt(fileName);
  if (!fileType || fileType === 'application/octet-stream') fileType = extMime || fileType;
  else if (extMime && fileType.startsWith('video/') && extMime.startsWith('audio/')) fileType = extMime;
  if (!isAllowedType(fileType)) {
    return new Response(JSON.stringify({ error: `File type not supported: ${fileType}` }), {
      status: 415, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  const sizeLimit = fileType.startsWith('image/') ? MAX_SIZE_IMAGE
                  : fileType.startsWith('video/') ? MAX_SIZE_VIDEO
                  : MAX_SIZE_AUDIO;
  if (fileSize > sizeLimit) {
    const limitMB = Math.round(sizeLimit / 1024 / 1024);
    return new Response(JSON.stringify({ error: `File too large (max ${limitMB} MB)` }), {
      status: 413, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  const ext = (fileName.split('.').pop() || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '');
  const key = `videos/${uid}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
  const cleanMime = fileType.split(';')[0].trim();

  let mpu;
  try {
    mpu = await env.BUCKET.createMultipartUpload(key, {
      httpMetadata:   { contentType: cleanMime },
      customMetadata: { uploaderUid: uid, originalName: fileName },
    });
  } catch(e) {
    return new Response(JSON.stringify({ error: 'Failed to create multipart upload: ' + e.message }), {
      status: 500, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  console.log(`[MPU] Created. key=${key} r2UploadId=${mpu.uploadId} uid=${uid}`);
  return new Response(JSON.stringify({ r2UploadId: mpu.uploadId, key }), {
    status: 200, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
  });
}

async function handleMpuPresign(request, env, cors, sec) {
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  // ── Verify Firebase ID token ──────────────────────────────────────────────
  let presignUid;
  try { presignUid = await _requireAuth(request, env); }
  catch (e) {
    return new Response(JSON.stringify({ error: e.message }), {
      status: e.status || 401, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  if (!env.R2_ACCESS_KEY_ID || !env.R2_SECRET_ACCESS_KEY) {
    // Gracefully fall back to proxy path — browser will use /mpu/part instead
    return new Response(JSON.stringify({ error: 'R2 presign not configured — use /mpu/part instead', fallback: true }), {
      status: 503, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  let body;
  try { body = await request.json(); }
  catch(e) {
    return new Response(JSON.stringify({ error: 'Invalid JSON' }), {
      status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  const key        = (body.key        || '').replace(/\.\./g, '');
  const r2UploadId =  body.r2UploadId || '';
  const partNumber = parseInt(body.partNumber || '0', 10);

  if (!key || !r2UploadId || partNumber < 1 || partNumber > 10000) {
    return new Response(JSON.stringify({ error: 'key, r2UploadId, and partNumber (1–10000) are required' }), {
      status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  // Enforce ownership: key must belong to the authenticated user
  const presignKeyOwned = key.startsWith(`${presignUid}/`) || key.startsWith(`profiles/${presignUid}/`) || key.startsWith(`videos/${presignUid}/`);
  if (!presignKeyOwned) {
    return new Response(JSON.stringify({ error: 'Forbidden: key does not belong to your account' }), {
      status: 403, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  const bucketName = env.BUCKET_NAME || 'legend';
  const accountId  = env.CLOUDFLARE_ACCOUNT_ID;
  if (!accountId) {
    return new Response(JSON.stringify({ error: 'CLOUDFLARE_ACCOUNT_ID not set' }), {
      status: 503, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  const s3Endpoint = `https://${accountId}.r2.cloudflarestorage.com`;
  const partUrl    = `${s3Endpoint}/${bucketName}/${encodeURIComponent(key)}?partNumber=${partNumber}&uploadId=${encodeURIComponent(r2UploadId)}`;
  const expires    = 3600;
  const now        = new Date();
  const dateStamp  = now.toISOString().slice(0, 10).replace(/-/g, '');
  const amzDate    = now.toISOString().replace(/[:\-]|\.\d{3}/g, '').slice(0, 16) + 'Z';
  const method     = 'PUT';
  const service    = 's3';
  const region     = 'auto';
  const credScope  = `${dateStamp}/${region}/${service}/aws4_request`;
  const signedHeaders = 'host';
  const host       = `${accountId}.r2.cloudflarestorage.com`;

  const urlObj = new URL(partUrl);
  urlObj.searchParams.set('X-Amz-Algorithm',     'AWS4-HMAC-SHA256');
  urlObj.searchParams.set('X-Amz-Credential',    `${env.R2_ACCESS_KEY_ID}/${credScope}`);
  urlObj.searchParams.set('X-Amz-Date',          amzDate);
  urlObj.searchParams.set('X-Amz-Expires',       String(expires));
  urlObj.searchParams.set('X-Amz-SignedHeaders', signedHeaders);
  urlObj.searchParams.sort();
  const canonicalQueryString = urlObj.searchParams.toString();

  const canonicalRequest = [
    method,
    `/${bucketName}/${key}`,
    canonicalQueryString,
    `host:${host}\n`,
    signedHeaders,
    'UNSIGNED-PAYLOAD',
  ].join('\n');

  const enc     = s => new TextEncoder().encode(s);
  const hashHex = async data => {
    const buf = await crypto.subtle.digest('SHA-256', typeof data === 'string' ? enc(data) : data);
    return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
  };
  const hmacKey = async (key, data) => {
    const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return new Uint8Array(await crypto.subtle.sign('HMAC', k, enc(data)));
  };

  const hashedCanonical = await hashHex(canonicalRequest);
  const stringToSign    = ['AWS4-HMAC-SHA256', amzDate, credScope, hashedCanonical].join('\n');

  const kDate    = await hmacKey(enc('AWS4' + env.R2_SECRET_ACCESS_KEY), dateStamp);
  const kRegion  = await hmacKey(kDate,    region);
  const kService = await hmacKey(kRegion,  service);
  const kSigning = await hmacKey(kService, 'aws4_request');

  const sigBuffer  = await crypto.subtle.sign('HMAC',
    await crypto.subtle.importKey('raw', kSigning, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']),
    enc(stringToSign));
  const signature  = Array.from(new Uint8Array(sigBuffer)).map(b => b.toString(16).padStart(2, '0')).join('');
  urlObj.searchParams.set('X-Amz-Signature', signature);

  console.log(`[MPU Presign] key=${key} part=${partNumber}`);
  return new Response(JSON.stringify({ presignedUrl: urlObj.toString() }), {
    status: 200, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
  });
}

async function handleMpuPart(request, env, cors, sec) {
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  // ── Verify Firebase ID token ──────────────────────────────────────────────
  let verifiedUid;
  try { verifiedUid = await _requireAuth(request, env); }
  catch (e) {
    return new Response(JSON.stringify({ error: e.message }), {
      status: e.status || 401, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  const url2       = new URL(request.url);
  const key        = decodeURIComponent(url2.searchParams.get('key')        || '').replace(/\.\./g, '');
  const r2UploadId = url2.searchParams.get('r2UploadId') || '';
  const partNumber = parseInt(url2.searchParams.get('partNumber') || '0', 10);

  if (!key || !r2UploadId || partNumber < 1 || partNumber > 10000) {
    return new Response(JSON.stringify({ error: 'key, r2UploadId, and partNumber (1-10000) are required' }), {
      status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }
  if (!request.body) {
    return new Response(JSON.stringify({ error: 'Request body (part bytes) is required' }), {
      status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  // Enforce ownership: key must belong to the authenticated user
  const partKeyOwned = key.startsWith(`${verifiedUid}/`) || key.startsWith(`profiles/${verifiedUid}/`) || key.startsWith(`videos/${verifiedUid}/`);
  if (!partKeyOwned) {
    return new Response(JSON.stringify({ error: 'Forbidden: key does not belong to your account' }), {
      status: 403, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  const upload = env.BUCKET.resumeMultipartUpload(key, r2UploadId);
  let uploadedPart;
  try {
    uploadedPart = await upload.uploadPart(partNumber, request.body);
  } catch(e) {
    return new Response(JSON.stringify({ error: 'Part upload failed: ' + e.message }), {
      status: 500, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  return new Response(JSON.stringify({ partNumber: uploadedPart.partNumber, etag: uploadedPart.etag }), {
    status: 200, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
  });
}

async function handleMpuComplete(request, env, cors, sec) {
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  // ── Verify Firebase ID token ──────────────────────────────────────────────
  let verifiedUid;
  try { verifiedUid = await _requireAuth(request, env); }
  catch (e) {
    return new Response(JSON.stringify({ error: e.message }), {
      status: e.status || 401, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  let body;
  try { body = await request.json(); }
  catch(e) {
    return new Response(JSON.stringify({ error: 'Invalid JSON' }), {
      status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  const key        = (body.key        || '').replace(/\.\./g, '');
  const r2UploadId =  body.r2UploadId || '';
  const parts      =  body.parts;

  if (!key || !r2UploadId || !Array.isArray(parts) || parts.length === 0) {
    return new Response(JSON.stringify({ error: 'key, r2UploadId, and parts[] are required' }), {
      status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  // Enforce ownership on the key being completed
  const completeKeyOwned = key.startsWith(`${verifiedUid}/`) || key.startsWith(`profiles/${verifiedUid}/`) || key.startsWith(`videos/${verifiedUid}/`);
  if (!completeKeyOwned) {
    return new Response(JSON.stringify({ error: 'Forbidden: key does not belong to your account' }), {
      status: 403, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  const upload = env.BUCKET.resumeMultipartUpload(key, r2UploadId);
  try {
    await upload.complete(parts);
  } catch(e) {
    return new Response(JSON.stringify({ error: 'Multipart complete failed: ' + e.message }), {
      status: 500, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  const publicUrl = `https://yellow-term-11e6.nthntjrn.workers.dev/${key}`;
  console.log(`[MPU] Complete. key=${key} parts=${parts.length} uid=${verifiedUid}`);
  return new Response(JSON.stringify({ url: publicUrl, key }), {
    status: 200, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
  });
}

async function handleMpuAbort(request, env, cors, sec) {
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  // ── Verify Firebase ID token ──────────────────────────────────────────────
  let verifiedUid;
  try { verifiedUid = await _requireAuth(request, env); }
  catch (e) {
    return new Response(JSON.stringify({ error: e.message }), {
      status: e.status || 401, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  let body;
  try { body = await request.json(); }
  catch(e) {
    return new Response(JSON.stringify({ error: 'Invalid JSON' }), {
      status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  const key        = (body.key        || '').replace(/\.\./g, '');
  const r2UploadId =  body.r2UploadId || '';
  if (!key || !r2UploadId) {
    return new Response(JSON.stringify({ error: 'key and r2UploadId are required' }), {
      status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  // Enforce ownership on the key being aborted
  const abortKeyOwned = key.startsWith(`${verifiedUid}/`) || key.startsWith(`profiles/${verifiedUid}/`) || key.startsWith(`videos/${verifiedUid}/`);
  if (!abortKeyOwned) {
    return new Response(JSON.stringify({ error: 'Forbidden: key does not belong to your account' }), {
      status: 403, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  const upload = env.BUCKET.resumeMultipartUpload(key, r2UploadId);
  try { await upload.abort(); } catch(e) { /* best-effort */ }
  return new Response(JSON.stringify({ aborted: true }), {
    status: 200, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
  });
}

// ── Cloudflare Stream: create a direct-upload URL ────────────────────────────
// POST /stream/upload-url   body: { uid, maxDurationSeconds?, title? }
// Requires secrets: CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN
async function handleStreamUploadUrl(request, env, cors, sec) {
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  if (!env.CLOUDFLARE_ACCOUNT_ID || !env.CLOUDFLARE_API_TOKEN) {
    console.error('[Stream] Missing CLOUDFLARE_ACCOUNT_ID or CLOUDFLARE_API_TOKEN secrets');
    return new Response(JSON.stringify({ error: 'Stream service not configured' }), {
      status: 503, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  let body;
  try { body = await request.json(); }
  catch(e) {
    return new Response(JSON.stringify({ error: 'Invalid JSON body' }), {
      status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  const uid    = (body.uid   || '').replace(/[^a-zA-Z0-9_-]/g, '');
  const title  = (body.title || '').slice(0, 255);
  const maxSec = Math.min(Math.max(parseInt(body.maxDurationSeconds || '10800', 10), 1), 36000);
  if (!uid) {
    return new Response(JSON.stringify({ error: 'uid is required' }), {
      status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  const expiry  = new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString();
  const payload = {
    maxDurationSeconds: maxSec, expiry, creator: uid,
    meta: title ? { name: title } : {},
    allowedOrigins: [
      'shadowfirelive.com', '*.shadowfirelive.com',
      'shadownexussocial.online', '*.shadownexussocial.online',
      'localhost', '127.0.0.1',
    ],
    requireSignedURLs: false,
  };

  let cfRes;
  try {
    cfRes = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/stream/direct_upload`,
      {
        method:  'POST',
        headers: { 'Authorization': `Bearer ${env.CLOUDFLARE_API_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }
    );
  } catch(e) {
    return new Response(JSON.stringify({ error: 'Failed to reach Cloudflare Stream API' }), {
      status: 502, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  let cfData;
  try { cfData = await cfRes.json(); } catch(e) {
    return new Response(JSON.stringify({ error: 'Invalid response from Cloudflare Stream API' }), {
      status: 502, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  if (!cfRes.ok || !cfData.success) {
    const msg      = cfData.errors?.[0]?.message || `Cloudflare API error ${cfRes.status}`;
    const isQuota  = /quota|capacity|storage|minutes|limit/i.test(msg);
    const status   = isQuota ? 503 : (cfRes.status >= 500 ? 502 : 400);
    console.error('[Stream] API error:', msg);
    return new Response(JSON.stringify({ error: msg, fallback: isQuota }), {
      status, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  const streamId  = cfData.result.uid;
  const uploadURL = cfData.result.uploadURL;
  console.log(`[Stream] Direct upload URL created. streamId=${streamId} uid=${uid}`);
  return new Response(JSON.stringify({ uploadURL, streamId }), {
    status: 200, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
  });
}

// GET /stream/status?id=<streamId>
// Requires secrets: CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN
async function handleStreamStatus(request, env, cors, sec) {
  if (request.method !== 'GET') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }
  if (!env.CLOUDFLARE_ACCOUNT_ID || !env.CLOUDFLARE_API_TOKEN) {
    return new Response(JSON.stringify({ error: 'Stream service not configured' }), {
      status: 503, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  const streamId = (new URL(request.url).searchParams.get('id') || '').replace(/[^a-zA-Z0-9]/g, '');
  if (!streamId) {
    return new Response(JSON.stringify({ error: 'id is required' }), {
      status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  let cfRes;
  try {
    cfRes = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/stream/${streamId}`,
      { method: 'GET', headers: { 'Authorization': `Bearer ${env.CLOUDFLARE_API_TOKEN}` } }
    );
  } catch(e) {
    return new Response(JSON.stringify({ error: 'Failed to reach Cloudflare Stream API' }), {
      status: 502, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  let cfData;
  try { cfData = await cfRes.json(); } catch(e) {
    return new Response(JSON.stringify({ error: 'Invalid response from Cloudflare Stream API' }), {
      status: 502, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  if (!cfRes.ok || !cfData.success) {
    const msg = cfData.errors?.[0]?.message || `Cloudflare API error ${cfRes.status}`;
    return new Response(JSON.stringify({ error: msg }), {
      status: cfRes.ok ? 200 : 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  const r       = cfData.result;
  const hlsUrl  = r.playback?.hls  || `https://videodelivery.net/${r.uid}/manifest/video.m3u8`;
  const thumbUrl = r.thumbnail     || `https://videodelivery.net/${r.uid}/thumbnails/thumbnail.jpg`;

  return new Response(JSON.stringify({
    streamId:        r.uid,
    status:          r.status?.state       || 'unknown',
    readyToStream:   r.readyToStream       || false,
    playbackUrl:     hlsUrl,
    dashUrl:         r.playback?.dash      || null,
    thumbnailUrl:    thumbUrl,
    duration:        r.duration            || null,
    pctComplete:     r.status?.pctComplete || null,
    errorReasonCode: r.status?.errorReasonCode || null,
    errorReasonText: r.status?.errorReasonText || null,
  }), {
    status: 200, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
  });
}

// POST /stream/delete   body: { idToken, streamId, ownerId }
// Verifies Firebase ID token then deletes the Cloudflare Stream video.
async function handleStreamDelete(request, env, cors, sec) {
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }
  if (!env.CLOUDFLARE_ACCOUNT_ID || !env.CLOUDFLARE_API_TOKEN) {
    return new Response(JSON.stringify({ error: 'Stream service not configured' }), {
      status: 503, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  let body;
  try { body = await request.json(); } catch(e) {
    return new Response(JSON.stringify({ error: 'Invalid JSON body' }), {
      status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  const { idToken, streamId, ownerId } = body || {};
  if (!idToken || !streamId || !ownerId) {
    return new Response(JSON.stringify({ error: 'idToken, streamId, and ownerId are required' }), {
      status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  // Verify Firebase ID token
  let verifiedUid;
  try {
    const tokenRes  = await fetch(
      `https://www.googleapis.com/identitytoolkit/v3/relyingparty/getAccountInfo?key=${env.FIREBASE_WEB_API_KEY || ''}`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken }) }
    );
    const tokenData = await tokenRes.json();
    if (!tokenRes.ok || !tokenData.users?.[0]?.localId) {
      console.error('[stream/delete] Token verification failed:', tokenData?.error?.message);
      return new Response(JSON.stringify({ error: 'Unauthorized: invalid or expired token' }), {
        status: 401, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
      });
    }
    verifiedUid = tokenData.users[0].localId;
  } catch(e) {
    return new Response(JSON.stringify({ error: 'Token verification failed' }), {
      status: 502, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  if (verifiedUid !== ownerId.replace(/[^a-zA-Z0-9_-]/g, '')) {
    return new Response(JSON.stringify({ error: 'Forbidden: you do not own this video' }), {
      status: 403, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  const safeStreamId = streamId.replace(/[^a-zA-Z0-9]/g, '');
  if (!safeStreamId) {
    return new Response(JSON.stringify({ error: 'Invalid streamId' }), {
      status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  try {
    const delRes = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/stream/${safeStreamId}`,
      { method: 'DELETE', headers: { 'Authorization': `Bearer ${env.CLOUDFLARE_API_TOKEN}` } }
    );
    if (delRes.status === 204 || delRes.status === 404) {
      console.log(`[stream/delete] Deleted streamId=${safeStreamId} uid=${verifiedUid}`);
      return new Response(JSON.stringify({ deleted: true, streamId: safeStreamId }), {
        status: 200, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
      });
    }
    const errData = await delRes.json().catch(() => ({}));
    const msg     = errData?.errors?.[0]?.message || `Cloudflare API error ${delRes.status}`;
    return new Response(JSON.stringify({ error: msg }), {
      status: 502, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  } catch(e) {
    return new Response(JSON.stringify({ error: 'Failed to reach Cloudflare Stream API' }), {
      status: 502, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }
}

// POST /r2/delete   body: { idToken, r2Key, ownerId }
// Verifies Firebase ID token, confirms key is owned by caller, then deletes from R2.
async function handleR2Delete(request, env, cors, sec) {
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  let body;
  try { body = await request.json(); } catch(e) {
    return new Response(JSON.stringify({ error: 'Invalid JSON body' }), {
      status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  const { idToken, r2Key, ownerId } = body || {};
  if (!idToken || !r2Key || !ownerId) {
    return new Response(JSON.stringify({ error: 'idToken, r2Key, and ownerId are required' }), {
      status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  // Verify Firebase ID token
  let verifiedUid;
  try {
    const tokenRes  = await fetch(
      `https://www.googleapis.com/identitytoolkit/v3/relyingparty/getAccountInfo?key=${env.FIREBASE_WEB_API_KEY || ''}`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken }) }
    );
    const tokenData = await tokenRes.json();
    if (!tokenRes.ok || !tokenData.users?.[0]?.localId) {
      return new Response(JSON.stringify({ error: 'Unauthorized: invalid or expired token' }), {
        status: 401, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
      });
    }
    verifiedUid = tokenData.users[0].localId;
  } catch(e) {
    return new Response(JSON.stringify({ error: 'Token verification failed' }), {
      status: 502, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  const safeOwnerId = ownerId.replace(/[^a-zA-Z0-9_-]/g, '');
  if (verifiedUid !== safeOwnerId) {
    return new Response(JSON.stringify({ error: 'Forbidden: you do not own this file' }), {
      status: 403, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  const safeKey = r2Key.replace(/\.\./g, '');
  const ownsKey = safeKey.startsWith(`${safeOwnerId}/`)
               || safeKey.startsWith(`profiles/${safeOwnerId}/`)
               || safeKey.startsWith(`videos/${safeOwnerId}/`)
               || safeKey.startsWith(`music/${safeOwnerId}/`)
               || safeKey.startsWith(`posts/${safeOwnerId}/`)
               || safeKey.startsWith(`radio/${safeOwnerId}/`)
               || safeKey.startsWith(`themes/${safeOwnerId}/`)
               || safeKey.startsWith(`users/${safeOwnerId}/`)
               // Shadow Nexus TV: a member may delete their own submission file
               // (used when they withdraw a pending submission).
               || safeKey.startsWith(`submissions/${safeOwnerId}/`);
  if (!ownsKey) {
    return new Response(JSON.stringify({ error: 'Forbidden: key does not belong to owner' }), {
      status: 403, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  try {
    await env.BUCKET.delete(safeKey);
    console.log(`[r2/delete] Deleted key=${safeKey} uid=${safeOwnerId}`);
    return new Response(JSON.stringify({ deleted: true, key: safeKey }), {
      status: 200, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  } catch(e) {
    return new Response(JSON.stringify({ error: 'R2 delete failed: ' + e.message }), {
      status: 500, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }
}

// ── POST /supabase-upload ─────────────────────────────────────────────────────
// Proxies an authenticated music upload to Supabase Storage.
// The Supabase service-role key lives ONLY here in the Worker — never in the browser.
// Auth: requires valid Firebase ID token (Bearer).
// FormData fields: file, path (storage key), bucket (optional, default: snx-music)
async function handleSupabaseUpload(request, env, cors, sec) {
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  // Verify Firebase identity
  let verifiedUid;
  try { verifiedUid = await _requireAuth(request, env); }
  catch (e) {
    return new Response(JSON.stringify({ error: e.message }), {
      status: e.status || 401, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  // Supabase service-role key required
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_KEY) {
    return new Response(JSON.stringify({ error: 'Supabase not configured on this Worker (set SUPABASE_URL and SUPABASE_SERVICE_KEY secrets)' }), {
      status: 503, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  let formData;
  try { formData = await request.formData(); }
  catch (e) {
    return new Response(JSON.stringify({ error: 'Invalid form data: ' + e.message }), {
      status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  const file   = formData.get('file');
  const bucket = (formData.get('bucket') || 'snx-music').replace(/[^a-zA-Z0-9_-]/g, '');
  let   key    = (formData.get('path')   || '').replace(/\.\./g, '').trim();

  if (!file || typeof file === 'string') {
    return new Response(JSON.stringify({ error: 'No file received' }), {
      status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  // Validate path ownership
  if (!key || !key.startsWith(`music/${verifiedUid}/`)) {
    key = `music/${verifiedUid}/${Date.now()}-${Math.random().toString(16).slice(2)}.${(file.name.split('.').pop()||'mp3').toLowerCase()}`;
  }

  // MIME + size check
  let mime = file.type || 'application/octet-stream';
  const extMime = mimeFromExt(file.name);
  if ((!mime || mime === 'application/octet-stream') && extMime) mime = extMime;
  const cleanMime = mime.split(';')[0].trim();

  const buffer = await file.arrayBuffer();
  const sizeLimit = cleanMime.startsWith('image/') ? MAX_SIZE_IMAGE : MAX_SIZE_AUDIO;
  if (buffer.byteLength > sizeLimit) {
    return new Response(JSON.stringify({ error: `File too large (max ${Math.round(sizeLimit/1024/1024)} MB)` }), {
      status: 413, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  // Upload to Supabase Storage using service-role key
  const supabaseUploadUrl = `${env.SUPABASE_URL}/storage/v1/object/${bucket}/${key}`;
  let sbRes;
  try {
    sbRes = await fetch(supabaseUploadUrl, {
      method: 'POST',
      headers: {
        'Authorization':  `Bearer ${env.SUPABASE_SERVICE_KEY}`,
        'Content-Type':   cleanMime,
        'x-upsert':       'false',
      },
      body: buffer
    });
  } catch (e) {
    return new Response(JSON.stringify({ error: 'Supabase upload failed: ' + e.message }), {
      status: 502, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  if (!sbRes.ok) {
    let detail = '(no details)';
    try { const d = await sbRes.json(); detail = d.message || d.error || JSON.stringify(d); } catch(_) {}
    return new Response(JSON.stringify({ error: `Supabase upload failed (HTTP ${sbRes.status}): ${detail}` }), {
      status: sbRes.status >= 500 ? 502 : sbRes.status,
      headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  const publicUrl = `${env.SUPABASE_URL}/storage/v1/object/public/${bucket}/${key}`;
  return new Response(JSON.stringify({ url: publicUrl, key }), {
    status: 200, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
  });
}

// ── POST /supabase-delete ─────────────────────────────────────────────────────
// Deletes an object from Supabase Storage.
// Auth: requires valid Firebase ID token (Bearer).
// Body JSON: { key, bucket }
async function handleSupabaseDelete(request, env, cors, sec) {
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  let verifiedUid;
  try { verifiedUid = await _requireAuth(request, env); }
  catch (e) {
    return new Response(JSON.stringify({ error: e.message }), {
      status: e.status || 401, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_KEY) {
    return new Response(JSON.stringify({ error: 'Supabase not configured' }), {
      status: 503, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  let body;
  try { body = await request.json(); } catch (_) { body = {}; }
  const key    = (body.key    || '').replace(/\.\./g, '');
  const bucket = (body.bucket || 'snx-music').replace(/[^a-zA-Z0-9_-]/g, '');

  if (!key.startsWith(`music/${verifiedUid}/`)) {
    return new Response(JSON.stringify({ error: 'Forbidden: key does not belong to your account' }), {
      status: 403, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  const delUrl = `${env.SUPABASE_URL}/storage/v1/object/${bucket}/${key}`;
  try {
    const res = await fetch(delUrl, {
      method:  'DELETE',
      headers: { 'Authorization': `Bearer ${env.SUPABASE_SERVICE_KEY}` }
    });
    if (!res.ok && res.status !== 404) {
      return new Response(JSON.stringify({ error: 'Supabase delete failed (HTTP ' + res.status + ')' }), {
        status: 502, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
      });
    }
    return new Response(JSON.stringify({ deleted: true, key }), {
      status: 200, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  } catch (e) {
    return new Response(JSON.stringify({ error: 'Supabase delete failed: ' + e.message }), {
      status: 502, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }
}

// ── LiveKit TURN credential provider ─────────────────────────────────────────
// GET /turn-credentials
//   Returns short-lived ICE server entries (STUN + TURN) from LiveKit.
//   Credentials expire in 1 hour (3600 s) — never cached beyond that.
//   Requires: Authorization: Bearer <firebase-id-token>   (authenticated users only)
//
// LiveKit RTCService.GetICEServers is a Twirp/JSON endpoint that returns:
//   { iceServers: [ { urls, username, credential } ] }
// Docs: https://docs.livekit.io/reference/server-apis/
async function handleTurnCredentials(request, env, cors, sec) {
  // Only allow authenticated users
  let uid;
  try { uid = await _requireAuth(request, env); }
  catch (e) {
    return new Response(JSON.stringify({ error: e.message }), {
      status: e.status || 401,
      headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  const apiKey    = env.LIVEKIT_API_KEY;
  const apiSecret = env.LIVEKIT_API_SECRET;
  const livekitUrl = (env.LIVEKIT_URL || '')
    .replace('wss://', 'https://')
    .replace('ws://',  'http://');

  if (!apiKey || !apiSecret) {
    return new Response(JSON.stringify({ error: 'LiveKit credentials not configured' }), {
      status: 500,
      headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  // Mint a minimal LiveKit JWT with no room/publish grants — only used to
  // authenticate the GetICEServers call. Valid for 65 seconds (enough for one call).
  const now = Math.floor(Date.now() / 1000);
  const token = await signLiveKitJwt(apiKey, apiSecret, {
    iss: apiKey,
    sub: uid,
    iat: now,
    exp: now + 65,
    nbf: now,
    video: {},   // no room grants needed for GetICEServers
  });

  let lkResp;
  try {
    lkResp = await fetch(`${livekitUrl}/twirp/livekit.RTCService/GetICEServers`, {
      method:  'POST',
      headers: {
        'Content-Type':  'application/json',
        'Authorization': `Bearer ${token}`,
      },
      body: JSON.stringify({}),
    });
  } catch (e) {
    return new Response(JSON.stringify({ error: 'LiveKit TURN API unreachable: ' + e.message }), {
      status: 502,
      headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  if (!lkResp.ok) {
    const errBody = await lkResp.text();
    return new Response(JSON.stringify({ error: 'LiveKit TURN API error: ' + errBody }), {
      status: lkResp.status,
      headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }

  const lkData = await lkResp.json();
  // lkData.iceServers is an array of { urls, username, credential }
  const iceServers = lkData.iceServers || [];

  return new Response(JSON.stringify({ iceServers }), {
    status: 200,
    headers: mergeHeaders(cors, sec, {
      'Content-Type':  'application/json',
      // Allow clients to cache the response for up to 50 minutes (credentials are valid 1 h)
      'Cache-Control': 'private, max-age=3000',
    })
  });
}


// ══════════════════════════════════════════════════════════════════════════════
//  BROADCAST DESTINATION MANAGER
//  Stores RTMP/RTMPS destinations (server URL + stream key) on behalf of the
//  Founder.  Stream keys are NEVER logged and NEVER returned to the client —
//  only a masked preview (last 4 chars) is sent back.
//
//  Storage: Firestore /broadcastDestinations/{destId}
//    Fields: name, serverUrl, streamKey (encrypted at rest by Firestore), enabled,
//            createdAt, updatedAt
//
//  Rules: isFounderEmail() write-only — enforced in firestore.rules.
//  These Worker routes are an additional layer: they verify the Firebase ID token
//  server-side before forwarding any write to Firestore REST.
//
//  Routes:
//    GET    /broadcast/destinations         — list destinations (keys masked)
//    POST   /broadcast/destinations         — create destination
//    PATCH  /broadcast/destinations/:id     — update destination
//    DELETE /broadcast/destinations/:id     — delete destination
// ══════════════════════════════════════════════════════════════════════════════

// Firestore project ID — used to build REST URLs
// Must be the Firebase project the site actually uses (index.html / firebase-config.js).
// It was 'shadownexussocial', so every Founder lookup hit the wrong project.
const FIRESTORE_PROJECT_ID = 'horr-a08f4';
const BROADCAST_COLLECTION = 'broadcastDestinations';

// Mask a stream key — show only last 4 characters, rest as ****
function _maskKey(key) {
  if (!key || key.length <= 4) return '****';
  return '*'.repeat(Math.min(key.length - 4, 20)) + key.slice(-4);
}

// Build Firestore REST base URL
function _fsUrl(projectId) {
  return `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents`;
}

// Convert a Firestore REST document object → plain JS object
function _fsDocToObj(doc) {
  if (!doc || !doc.fields) return null;
  const obj = { _id: (doc.name || '').split('/').pop() };
  for (const [k, v] of Object.entries(doc.fields)) {
    if (v.stringValue  !== undefined) obj[k] = v.stringValue;
    else if (v.booleanValue !== undefined) obj[k] = v.booleanValue;
    else if (v.integerValue !== undefined) obj[k] = Number(v.integerValue);
    else if (v.timestampValue !== undefined) obj[k] = v.timestampValue;
    else obj[k] = null;
  }
  return obj;
}

// Convert a plain JS object → Firestore REST fields map
function _objToFsFields(obj) {
  const fields = {};
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === 'string')  fields[k] = { stringValue: v };
    else if (typeof v === 'boolean') fields[k] = { booleanValue: v };
    else if (typeof v === 'number')  fields[k] = { integerValue: String(v) };
  }
  return fields;
}

// ── Verify caller is the Founder via Firebase ID token ───────────────────────
// Returns the verified UID. Throws if not authenticated or not the Founder.
async function _requireFounder(request, env) {
  const uid = await _requireAuth(request, env);
  // Fetch the user's record from Firestore to confirm founder role
  // (same check as isFounder() rule, but server-side in the Worker)
  const userUrl = `${_fsUrl(FIRESTORE_PROJECT_ID)}/users/${uid}`;
  const authHeader = request.headers.get('Authorization') || '';
  const userRes = await fetch(userUrl, {
    headers: { 'Authorization': authHeader }
  }).catch(() => null);
  if (!userRes || !userRes.ok) {
    // FAIL CLOSED. This used to `return uid` here, which let ANY signed-in
    // user through whenever the lookup failed (it always failed, because the
    // project ID pointed at the wrong Firebase project). R2 writes/deletes
    // done by the Worker are NOT protected by Firestore rules.
    throw Object.assign(new Error('Forbidden: could not verify Founder role'), { status: 403 });
  }
  const userData = await userRes.json().catch(() => ({}));
  const role = userData?.fields?.role?.stringValue || '';
  if (role !== 'founder') {
    throw Object.assign(new Error('Forbidden: Founder access required'), { status: 403 });
  }
  return uid;
}

// GET /broadcast/destinations
async function handleBroadcastList(request, env, cors, sec) {
  let uid;
  try { uid = await _requireFounder(request, env); }
  catch (e) {
    return new Response(JSON.stringify({ error: e.message }),
      { status: e.status || 401, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
  }

  const authHeader = request.headers.get('Authorization') || '';
  const listUrl = `${_fsUrl(FIRESTORE_PROJECT_ID)}/${BROADCAST_COLLECTION}`;
  let fsRes;
  try { fsRes = await fetch(listUrl, { headers: { 'Authorization': authHeader } }); }
  catch (e) {
    return new Response(JSON.stringify({ error: 'Firestore unreachable' }),
      { status: 502, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
  }

  const fsData = await fsRes.json().catch(() => ({}));
  const docs = (fsData.documents || []).map(doc => {
    const obj = _fsDocToObj(doc);
    if (!obj) return null;
    // NEVER return the full stream key — only a masked preview
    if (obj.streamKey) {
      obj.streamKeyMasked = _maskKey(obj.streamKey);
      delete obj.streamKey;
    }
    return obj;
  }).filter(Boolean);

  return new Response(JSON.stringify({ destinations: docs }),
    { status: 200, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
}

// POST /broadcast/destinations  body: { name, serverUrl, streamKey, enabled }
async function handleBroadcastCreate(request, env, cors, sec) {
  let uid;
  try { uid = await _requireFounder(request, env); }
  catch (e) {
    return new Response(JSON.stringify({ error: e.message }),
      { status: e.status || 401, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
  }

  let body;
  try { body = await request.json(); } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON' }),
      { status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
  }

  const { name, serverUrl, streamKey, enabled = true } = body || {};
  if (!name || !serverUrl || !streamKey) {
    return new Response(JSON.stringify({ error: 'name, serverUrl, and streamKey are required' }),
      { status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
  }
  // Validate serverUrl starts with rtmp:// or rtmps://
  if (!/^rtmps?:\/\//i.test(serverUrl)) {
    return new Response(JSON.stringify({ error: 'serverUrl must start with rtmp:// or rtmps://' }),
      { status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
  }

  const now = new Date().toISOString();
  const docFields = _objToFsFields({ name, serverUrl, streamKey, enabled, createdAt: now, updatedAt: now, createdBy: uid });

  const authHeader = request.headers.get('Authorization') || '';
  const createUrl = `${_fsUrl(FIRESTORE_PROJECT_ID)}/${BROADCAST_COLLECTION}`;
  let fsRes;
  try {
    fsRes = await fetch(createUrl, {
      method: 'POST',
      headers: { 'Authorization': authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: docFields })
    });
  } catch (e) {
    return new Response(JSON.stringify({ error: 'Firestore write failed: ' + e.message }),
      { status: 502, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
  }

  if (!fsRes.ok) {
    const errData = await fsRes.json().catch(() => ({}));
    const msg = errData?.error?.message || `Firestore error ${fsRes.status}`;
    return new Response(JSON.stringify({ error: msg }),
      { status: fsRes.status, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
  }

  const created = await fsRes.json().catch(() => ({}));
  const obj = _fsDocToObj(created);
  if (obj && obj.streamKey) {
    obj.streamKeyMasked = _maskKey(obj.streamKey);
    delete obj.streamKey;
  }

  // Log only name + masked key — never the full key
  console.log(`[broadcast/create] uid=${uid} name=${name} key=${_maskKey(streamKey)}`);

  return new Response(JSON.stringify({ destination: obj }),
    { status: 201, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
}

// PATCH /broadcast/destinations/:id  body: { name?, serverUrl?, streamKey?, enabled? }
async function handleBroadcastUpdate(request, env, cors, sec, destId) {
  let uid;
  try { uid = await _requireFounder(request, env); }
  catch (e) {
    return new Response(JSON.stringify({ error: e.message }),
      { status: e.status || 401, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
  }

  let body;
  try { body = await request.json(); } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON' }),
      { status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
  }

  const allowed = ['name', 'serverUrl', 'streamKey', 'enabled'];
  const update = { updatedAt: new Date().toISOString() };
  for (const k of allowed) {
    if (body[k] !== undefined) update[k] = body[k];
  }

  if (update.serverUrl && !/^rtmps?:\/\//i.test(update.serverUrl)) {
    return new Response(JSON.stringify({ error: 'serverUrl must start with rtmp:// or rtmps://' }),
      { status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
  }

  const docFields = _objToFsFields(update);
  // Build updateMask so only provided fields are touched
  const updateMask = Object.keys(update).map(k => `updateMask.fieldPaths=${encodeURIComponent(k)}`).join('&');

  const authHeader = request.headers.get('Authorization') || '';
  const patchUrl = `${_fsUrl(FIRESTORE_PROJECT_ID)}/${BROADCAST_COLLECTION}/${destId}?${updateMask}`;
  let fsRes;
  try {
    fsRes = await fetch(patchUrl, {
      method: 'PATCH',
      headers: { 'Authorization': authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: docFields })
    });
  } catch (e) {
    return new Response(JSON.stringify({ error: 'Firestore write failed: ' + e.message }),
      { status: 502, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
  }

  if (!fsRes.ok) {
    const errData = await fsRes.json().catch(() => ({}));
    const msg = errData?.error?.message || `Firestore error ${fsRes.status}`;
    return new Response(JSON.stringify({ error: msg }),
      { status: fsRes.status, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
  }

  const updated = await fsRes.json().catch(() => ({}));
  const obj = _fsDocToObj(updated);
  if (obj && obj.streamKey) {
    obj.streamKeyMasked = _maskKey(obj.streamKey);
    delete obj.streamKey;
  }

  if (body.streamKey) console.log(`[broadcast/update] uid=${uid} id=${destId} key=**** (updated)`);
  else console.log(`[broadcast/update] uid=${uid} id=${destId}`);

  return new Response(JSON.stringify({ destination: obj }),
    { status: 200, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
}

// DELETE /broadcast/destinations/:id
async function handleBroadcastDelete(request, env, cors, sec, destId) {
  let uid;
  try { uid = await _requireFounder(request, env); }
  catch (e) {
    return new Response(JSON.stringify({ error: e.message }),
      { status: e.status || 401, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
  }

  const authHeader = request.headers.get('Authorization') || '';
  const delUrl = `${_fsUrl(FIRESTORE_PROJECT_ID)}/${BROADCAST_COLLECTION}/${destId}`;
  let fsRes;
  try {
    fsRes = await fetch(delUrl, {
      method: 'DELETE',
      headers: { 'Authorization': authHeader }
    });
  } catch (e) {
    return new Response(JSON.stringify({ error: 'Firestore delete failed: ' + e.message }),
      { status: 502, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
  }

  if (!fsRes.ok && fsRes.status !== 404) {
    const errData = await fsRes.json().catch(() => ({}));
    const msg = errData?.error?.message || `Firestore error ${fsRes.status}`;
    return new Response(JSON.stringify({ error: msg }),
      { status: fsRes.status, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
  }

  console.log(`[broadcast/delete] uid=${uid} id=${destId}`);
  return new Response(JSON.stringify({ deleted: true, id: destId }),
    { status: 200, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
}

// ══════════════════════════════════════════════════════════════════════════════
//  BROADCAST CONTROL PLANE — proxies to the server-side broadcast engine
//
//  The browser cannot reach the broadcast service directly (it listens on
//  127.0.0.1 only).  This Worker acts as the secure gateway:
//    1. Verifies the Firebase ID token (Founder only)
//    2. Signs a short-lived SNX founder token using SNX_MEDIA_SERVER_SECRET
//    3. Forwards the request to the broadcast service at SNX_BROADCAST_SERVICE_URL
//
//  Routes:
//    POST /broadcast/start   — start the broadcast
//    POST /broadcast/stop    — stop the broadcast
//    GET  /broadcast/status  — full engine status (no secrets)
//
//  Required Worker secrets / vars:
//    SNX_MEDIA_SERVER_SECRET   — shared secret for SNX token signing
//    SNX_BROADCAST_SERVICE_URL — e.g. http://127.0.0.1:3100  (only reachable on VPS)
//
//  NEVER forward stream keys, RTMP URLs, or Firebase credentials.
// ══════════════════════════════════════════════════════════════════════════════

async function handleBroadcastStart(request, env, cors, sec) {
  // 1. Verify Founder
  let uid;
  try { uid = await _requireFounder(request, env); }
  catch (e) {
    return new Response(JSON.stringify({ error: e.message }),
      { status: e.status || 401, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
  }

  const broadcastUrl = env.SNX_BROADCAST_SERVICE_URL;
  if (!broadcastUrl) {
    return new Response(JSON.stringify({ error: 'Broadcast service not configured (set SNX_BROADCAST_SERVICE_URL)' }),
      { status: 503, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
  }
  const secret = env.SNX_MEDIA_SERVER_SECRET;
  if (!secret) {
    return new Response(JSON.stringify({ error: 'Broadcast auth not configured (set SNX_MEDIA_SERVER_SECRET)' }),
      { status: 503, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
  }

  // 2. Sign a short-lived SNX founder token
  const now = Math.floor(Date.now() / 1000);
  const snxToken = await _signSnxToken(secret, {
    uid, role: 'founder', roomId: 'broadcast', iat: now, exp: now + 300
  });

  // 3. Read body (forceRefreshDestinations flag)
  let body = {};
  try { body = await request.json(); } catch (_) {}

  // 4. Forward to broadcast service
  let svcRes;
  try {
    svcRes = await fetch(`${broadcastUrl}/broadcast/start`, {
      method:  'POST',
      headers: { 'Authorization': `Bearer ${snxToken}`, 'Content-Type': 'application/json' },
      body:    JSON.stringify(body),
    });
  } catch (e) {
    return new Response(JSON.stringify({ error: 'Broadcast service unreachable: ' + e.message }),
      { status: 502, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
  }

  const data = await svcRes.json().catch(() => ({}));
  console.log(`[broadcast/start] uid=${uid} status=${svcRes.status}`);
  return new Response(JSON.stringify(data),
    { status: svcRes.status, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
}

async function handleBroadcastStop(request, env, cors, sec) {
  // 1. Verify Founder
  let uid;
  try { uid = await _requireFounder(request, env); }
  catch (e) {
    return new Response(JSON.stringify({ error: e.message }),
      { status: e.status || 401, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
  }

  const broadcastUrl = env.SNX_BROADCAST_SERVICE_URL;
  if (!broadcastUrl) {
    return new Response(JSON.stringify({ error: 'Broadcast service not configured (set SNX_BROADCAST_SERVICE_URL)' }),
      { status: 503, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
  }
  const secret = env.SNX_MEDIA_SERVER_SECRET;
  if (!secret) {
    return new Response(JSON.stringify({ error: 'Broadcast auth not configured (set SNX_MEDIA_SERVER_SECRET)' }),
      { status: 503, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
  }

  const now = Math.floor(Date.now() / 1000);
  const snxToken = await _signSnxToken(secret, {
    uid, role: 'founder', roomId: 'broadcast', iat: now, exp: now + 300
  });

  let svcRes;
  try {
    svcRes = await fetch(`${broadcastUrl}/broadcast/stop`, {
      method:  'POST',
      headers: { 'Authorization': `Bearer ${snxToken}`, 'Content-Type': 'application/json' },
      body:    '{}',
    });
  } catch (e) {
    return new Response(JSON.stringify({ error: 'Broadcast service unreachable: ' + e.message }),
      { status: 502, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
  }

  const data = await svcRes.json().catch(() => ({}));
  console.log(`[broadcast/stop] uid=${uid} status=${svcRes.status}`);
  return new Response(JSON.stringify(data),
    { status: svcRes.status, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
}

async function handleBroadcastStatus(request, env, cors, sec) {
  // 1. Verify Founder
  let uid;
  try { uid = await _requireFounder(request, env); }
  catch (e) {
    return new Response(JSON.stringify({ error: e.message }),
      { status: e.status || 401, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
  }

  const broadcastUrl = env.SNX_BROADCAST_SERVICE_URL;
  if (!broadcastUrl) {
    return new Response(JSON.stringify({ error: 'Broadcast service not configured (set SNX_BROADCAST_SERVICE_URL)' }),
      { status: 503, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
  }
  const secret = env.SNX_MEDIA_SERVER_SECRET;
  if (!secret) {
    return new Response(JSON.stringify({ error: 'Broadcast auth not configured (set SNX_MEDIA_SERVER_SECRET)' }),
      { status: 503, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
  }

  const now = Math.floor(Date.now() / 1000);
  const snxToken = await _signSnxToken(secret, {
    uid, role: 'founder', roomId: 'broadcast', iat: now, exp: now + 300
  });

  let svcRes;
  try {
    svcRes = await fetch(`${broadcastUrl}/broadcast/status`, {
      method:  'GET',
      headers: { 'Authorization': `Bearer ${snxToken}` },
    });
  } catch (e) {
    return new Response(JSON.stringify({ error: 'Broadcast service unreachable: ' + e.message }),
      { status: 502, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
  }

  const data = await svcRes.json().catch(() => ({}));
  // Safety: ensure no stream keys leak through the status response
  // (the broadcast service is supposed to guarantee this, but we double-check)
  const safeJson = JSON.stringify(data).replace(/"streamKey"\s*:\s*"[^"]*"/g, '"streamKey":"[redacted]"');
  return new Response(safeJson,
    { status: svcRes.status, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }) });
}


// ── TV Media Upload to Central Library (Founder only) ────────────────────
//
//   POST /tv/upload-media-library
//     Authorization: Bearer <firebase-id-token>
//     FormData: { file, mediaKind ('video'|'audio'|'image'), title, artist }
//
//   No channelId required. File is stored under tv/library/{mediaKind}/...
//   Firestore metadata doc is created by the client (snx-tv.js) after success.
//
async function handleTvUploadLibrary(request, env, cors, sec) {
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }
  let founderUid;
  try { founderUid = await _requireFounder(request, env); }
  catch (e) {
    return new Response(JSON.stringify({ error: e.message }), {
      status: e.status || 403, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }
  let formData;
  try { formData = await request.formData(); }
  catch (e) {
    return new Response(JSON.stringify({ error: 'Invalid form data: ' + e.message }), {
      status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }
  const file      = formData.get('file');
  const mediaKind = formData.get('mediaKind') || 'audio';
  const title     = (formData.get('title')  || '').slice(0, 200);
  const artist    = (formData.get('artist') || '').slice(0, 200);
  if (!file || typeof file === 'string') {
    return new Response(JSON.stringify({ error: 'No file received' }), {
      status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }
  if (!['video', 'audio', 'image'].includes(mediaKind)) {
    return new Response(JSON.stringify({ error: 'mediaKind must be video, audio, or image' }), {
      status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }
  let mime = file.type || '';
  const extMime = mimeFromExt(file.name);
  if (!mime || mime === 'application/octet-stream') mime = extMime || mime;
  const kindOk =
    (mediaKind === 'video' && mime.startsWith('video/')) ||
    (mediaKind === 'audio' && (mime.startsWith('audio/') || mime === 'application/octet-stream')) ||
    (mediaKind === 'image' && mime.startsWith('image/'));
  if (!kindOk) {
    return new Response(JSON.stringify({ error: 'File type "' + mime + '" does not match mediaKind "' + mediaKind + '"' }), {
      status: 415, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }
  const sizeLimit =
    mediaKind === 'video' ? MAX_SIZE_VIDEO :
    mediaKind === 'audio' ? MAX_SIZE_AUDIO :
    MAX_SIZE_IMAGE;
  const buffer = await file.arrayBuffer();
  if (buffer.byteLength > sizeLimit) {
    const limitMB = Math.round(sizeLimit / 1024 / 1024);
    return new Response(JSON.stringify({ error: 'File too large (max ' + limitMB + ' MB for ' + mediaKind + ')' }), {
      status: 413, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }
  const ts       = Date.now();
  const safeName = (file.name || 'upload').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80);
  // Store under tv/library/ — no channelId in the path
  const key       = 'tv/library/' + mediaKind + '/' + ts + '_' + safeName;
  const cleanMime = (mime || 'application/octet-stream').split(';')[0].trim();
  try {
    await env.BUCKET.put(key, buffer, {
      httpMetadata:   { contentType: cleanMime },
      customMetadata: { uploaderUid: founderUid, originalName: file.name, title, artist, mediaKind }
    });
  } catch (e) {
    return new Response(JSON.stringify({ error: 'R2 upload failed: ' + e.message }), {
      status: 500, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }
  const publicUrl = 'https://yellow-term-11e6.nthntjrn.workers.dev/' + key;
  return new Response(JSON.stringify({ url: publicUrl, key, mediaKind, title, artist }), {
    status: 200, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
  });
}

// ── TV Media Upload (legacy — channel-scoped, kept for backward compat) ───
//
//   POST /tv/upload-media
//     Authorization: Bearer <firebase-id-token>
//     FormData: { file, channelId, mediaKind ('video'|'audio'|'image'), title, artist }
//
async function handleTvUpload(request, env, cors, sec) {
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }
  let founderUid;
  try { founderUid = await _requireFounder(request, env); }
  catch (e) {
    return new Response(JSON.stringify({ error: e.message }), {
      status: e.status || 403, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }
  let formData;
  try { formData = await request.formData(); }
  catch (e) {
    return new Response(JSON.stringify({ error: 'Invalid form data: ' + e.message }), {
      status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }
  const file       = formData.get('file');
  const channelId  = (formData.get('channelId') || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
  const mediaKind  = formData.get('mediaKind') || 'video';
  const title      = (formData.get('title')  || '').slice(0, 200);
  const artist     = (formData.get('artist') || '').slice(0, 200);
  if (!file || typeof file === 'string') {
    return new Response(JSON.stringify({ error: 'No file received' }), {
      status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }
  if (!channelId) {
    return new Response(JSON.stringify({ error: 'channelId is required' }), {
      status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }
  if (!['video', 'audio', 'image'].includes(mediaKind)) {
    return new Response(JSON.stringify({ error: 'mediaKind must be video, audio, or image' }), {
      status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }
  let mime = file.type || '';
  const extMime = mimeFromExt(file.name);
  if (!mime || mime === 'application/octet-stream') mime = extMime || mime;
  const kindOk =
    (mediaKind === 'video' && mime.startsWith('video/')) ||
    (mediaKind === 'audio' && (mime.startsWith('audio/') || mime === 'application/octet-stream')) ||
    (mediaKind === 'image' && mime.startsWith('image/'));
  if (!kindOk) {
    return new Response(JSON.stringify({ error: 'File type "' + mime + '" does not match mediaKind "' + mediaKind + '"' }), {
      status: 415, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }
  const sizeLimit =
    mediaKind === 'video' ? MAX_SIZE_VIDEO :
    mediaKind === 'audio' ? MAX_SIZE_AUDIO :
    MAX_SIZE_IMAGE;
  const buffer = await file.arrayBuffer();
  if (buffer.byteLength > sizeLimit) {
    const limitMB = Math.round(sizeLimit / 1024 / 1024);
    return new Response(JSON.stringify({ error: 'File too large (max ' + limitMB + ' MB for ' + mediaKind + ')' }), {
      status: 413, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }
  const ts       = Date.now();
  const safeName = (file.name || 'upload').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80);
  const key      = 'tv/' + channelId + '/' + mediaKind + '/' + ts + '_' + safeName;
  const cleanMime = (mime || 'application/octet-stream').split(';')[0].trim();
  try {
    await env.BUCKET.put(key, buffer, {
      httpMetadata:   { contentType: cleanMime },
      customMetadata: { uploaderUid: founderUid, originalName: file.name, title, artist, channelId, mediaKind }
    });
  } catch (e) {
    return new Response(JSON.stringify({ error: 'R2 upload failed: ' + e.message }), {
      status: 500, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }
  const publicUrl = 'https://yellow-term-11e6.nthntjrn.workers.dev/' + key;
  return new Response(JSON.stringify({ url: publicUrl, key, mediaKind, channelId, title, artist }), {
    status: 200, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
  });
}

// ── TV Media Delete (Founder only) ─────────────────────────────────────────
//   DELETE /tv/delete-media   Body JSON: { key }
//
async function handleTvDeleteMedia(request, env, cors, sec) {
  if (request.method !== 'DELETE') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }
  let founderUid;
  try { founderUid = await _requireFounder(request, env); }
  catch (e) {
    return new Response(JSON.stringify({ error: e.message }), {
      status: e.status || 403, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }
  void founderUid;
  let body;
  try { body = await request.json(); }
  catch (_) { body = {}; }
  const key = (body.key || '').replace(/\.\./g, '');
  // tv/…          — Founder library uploads
  // submissions/… — member TV submissions the Founder declined or took off air
  if (!key || !(key.startsWith('tv/') || key.startsWith('submissions/'))) {
    return new Response(JSON.stringify({ error: 'Invalid or missing key — must start with tv/ or submissions/' }), {
      status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }
  try {
    await env.BUCKET.delete(key);
    return new Response(JSON.stringify({ deleted: true, key }), {
      status: 200, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  } catch (e) {
    return new Response(JSON.stringify({ error: 'R2 delete failed: ' + e.message }), {
      status: 500, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });
  }
}



// ═════════════════════════════════════════════════════════════════════════════
// ── PUSH NOTIFICATIONS (BUILD SNS-2026-PUSH-001) ─────────────────────────────
// Real device pushes via Firebase Cloud Messaging (HTTP v1).
//
//   POST /push/notify  { targetUid, notifId }   Authorization: Bearer <idToken>
//     Sends one push for an in-app notification the CALLER just created at
//     notifications/{targetUid}/items/{notifId}. The worker reads that doc
//     itself (service account), so the text is never taken from the request.
//     Checks: caller is the doc's actor, doc is < 5 min old, not pushed yet,
//     target has not blocked the caller, target's notifPrefs allow the type.
//
//   POST /push/test    {}                          Authorization: Bearer <idToken>
//     Sends a test push to the caller's own devices.
//
// Needs ONE secret: FCM_SERVICE_ACCOUNT = the Firebase service-account JSON
//   npx wrangler secret put FCM_SERVICE_ACCOUNT < service-account.json
// (FIREBASE_SERVICE_ACCOUNT or FIREBASE_SERVICE_KEY also work if they hold that
// JSON.) GET /push/status says whether a usable key is set.
// Without it both endpoints answer 503 { configured:false } and the app keeps
// using its old in-app queue — nothing breaks.
// ═════════════════════════════════════════════════════════════════════════════

const PUSH_MAX_AGE_MS   = 5 * 60 * 1000;
const PUSH_RATE_PER_MIN = 120;     // per caller, per worker isolate
const PUSH_TEST_PER_MIN = 3;
const _pushRate = new Map();       // uid → [timestamps]
let   _gTokenCache = null;         // { token, exp, email }

function _pushJson(obj, status, cors, sec) {
  return new Response(JSON.stringify(obj), {
    status: status || 200, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' }),
  });
}

function _pushRateOk(key, limit) {
  const now = Date.now();
  const arr = (_pushRate.get(key) || []).filter(t => now - t < 60000);
  if (arr.length >= limit) { _pushRate.set(key, arr); return false; }
  arr.push(now); _pushRate.set(key, arr);
  if (_pushRate.size > 5000) _pushRate.clear();
  return true;
}

// PUSH-KEY-001: the key may be stored under any of these names. The worker
// already holds FIREBASE_SERVICE_KEY; it is used only if it really is a
// service-account key (JSON with client_email + private_key, optionally
// base64-encoded). Names are tried in this order.
const PUSH_KEY_NAMES = ['FCM_SERVICE_ACCOUNT', 'FIREBASE_SERVICE_ACCOUNT', 'FIREBASE_SERVICE_KEY'];

function _parseServiceAccount(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return (raw.client_email && raw.private_key) ? raw : null;
  const str = String(raw).trim();
  for (const text of [str, (() => { try { return atob(str); } catch (_) { return ''; } })()]) {
    if (!text || text[0] !== '{') continue;
    try {
      const sa = JSON.parse(text);
      if (sa && sa.client_email && sa.private_key) return sa;
    } catch (_) {}
  }
  return null;
}

// { sa, name } for the first valid key, or null.
function _pushServiceAccountInfo(env) {
  for (const name of PUSH_KEY_NAMES) {
    const sa = _parseServiceAccount(env[name]);
    if (sa) return { sa, name };
  }
  return null;
}

function _pushServiceAccount(env) {
  // Same Firebase service-account key serves push and admin actions.
  const info = _pushServiceAccountInfo(env);
  return info ? info.sa : null;
}

// GET /push/status — public, says only whether push is set up. Never returns
// any part of the key. The Google check is cached (token ~1 h, failure 5 min).
let _pushStatusCache = null;   // { at, body }
async function handlePushStatus(request, env, cors, sec) {
  if (request.method !== 'GET') return _pushJson({ error: 'Method not allowed' }, 405, cors, sec);
  if (_pushStatusCache && Date.now() - _pushStatusCache.at < (_pushStatusCache.body.keyWorks ? 3600e3 : 300e3)) {
    return _pushJson(_pushStatusCache.body, 200, cors, sec);
  }
  const info = _pushServiceAccountInfo(env);
  const body = {
    configured:     !!info,
    keyName:        info ? info.name : null,
    projectMatches: info ? (!info.sa.project_id || info.sa.project_id === FIRESTORE_PROJECT_ID) : null,
    keyWorks:       false,
    namesChecked:   PUSH_KEY_NAMES.map(n => ({ name: n, present: !!env[n], validKey: !!_parseServiceAccount(env[n]) })),
  };
  if (info) {
    try { await _googleAccessToken(env); body.keyWorks = true; }
    catch (e) { body.keyError = String(e && e.message || 'failed').replace(/[A-Za-z0-9_-]{30,}/g, '…').slice(0, 120); }
  }
  _pushStatusCache = { at: Date.now(), body };
  return _pushJson(body, 200, cors, sec);
}

function _b64url(bytes) {
  let s = '';
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i++) s += String.fromCharCode(arr[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function _b64urlStr(str) { return _b64url(new TextEncoder().encode(str)); }

// Google OAuth access token from the service account (JWT bearer grant, RS256).
async function _googleAccessToken(env) {
  const sa = _pushServiceAccount(env);
  if (!sa) throw Object.assign(new Error('Push not configured'), { status: 503, configured: false });
  const now = Math.floor(Date.now() / 1000);
  if (_gTokenCache && _gTokenCache.email === sa.client_email && _gTokenCache.exp - 60 > now) return _gTokenCache.token;

  const pem = String(sa.private_key).replace(/\\n/g, '\n')
    .replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s+/g, '');
  const der = Uint8Array.from(atob(pem), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der.buffer,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const header = _b64urlStr(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = _b64urlStr(JSON.stringify({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/firebase.messaging https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/identitytoolkit',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now, exp: now + 3600,
  }));
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(header + '.' + claims));
  const jwt = header + '.' + claims + '.' + _b64url(sig);

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=' + encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer') + '&assertion=' + jwt,
  }).catch(() => null);
  const data = res ? await res.json().catch(() => ({})) : {};
  if (!res || !res.ok || !data.access_token) {
    throw Object.assign(new Error('Could not get Google access token' + (data.error ? ': ' + data.error : '')), { status: 502 });
  }
  _gTokenCache = { token: data.access_token, exp: now + (Number(data.expires_in) || 3600), email: sa.client_email };
  return data.access_token;
}

// Full Firestore REST value → JS (maps, arrays, timestamps included).
function _fsVal(v) {
  if (!v || typeof v !== 'object') return null;
  if ('stringValue'    in v) return v.stringValue;
  if ('booleanValue'   in v) return v.booleanValue;
  if ('integerValue'   in v) return Number(v.integerValue);
  if ('doubleValue'    in v) return Number(v.doubleValue);
  if ('timestampValue' in v) return Date.parse(v.timestampValue);
  if ('nullValue'      in v) return null;
  if ('arrayValue'     in v) return (v.arrayValue.values || []).map(_fsVal);
  if ('mapValue'       in v) {
    const o = {};
    for (const [k, x] of Object.entries(v.mapValue.fields || {})) o[k] = _fsVal(x);
    return o;
  }
  return null;
}
function _fsDocFull(doc) {
  if (!doc || !doc.fields) return null;
  const o = {};
  for (const [k, v] of Object.entries(doc.fields)) o[k] = _fsVal(v);
  return o;
}

async function _adminGet(token, path) {
  const res = await fetch(`${_fsUrl(FIRESTORE_PROJECT_ID)}/${path}`, {
    headers: { Authorization: 'Bearer ' + token },
  }).catch(() => null);
  if (!res) throw Object.assign(new Error('Firestore unreachable'), { status: 502 });
  if (res.status === 404) return null;
  if (!res.ok) throw Object.assign(new Error('Firestore read failed (' + res.status + ')'), { status: 502 });
  const raw = await res.json().catch(() => null);
  return raw ? { data: _fsDocFull(raw) || {}, updateTime: raw.updateTime, name: raw.name } : null;
}

async function _adminCommit(token, writes) {
  const base = `https://firestore.googleapis.com/v1/projects/${FIRESTORE_PROJECT_ID}/databases/(default)/documents:commit`;
  const res = await fetch(base, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ writes }),
  }).catch(() => null);
  return !!(res && res.ok);
}

function _docName(path) {
  return `projects/${FIRESTORE_PROJECT_ID}/databases/(default)/documents/${path}`;
}

// notifPrefs key for each notification type (same as the app's old typeMap).
const PUSH_PREF_KEY = {
  message: 'messages', like: 'likes', repost: 'likes',
  comment: 'comments', reply: 'comments', wallPost: 'comments',
  follow: 'followers', friendRequest: 'followers', friendAccepted: 'followers',
  familyInvite: 'followers', familyAccepted: 'followers', familyDeclined: 'followers',
  mention: 'mentions', tag: 'tags', announcement: 'announcements', live: 'live',
};

function _clip(s, n) {
  s = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

// Title + body built on the server from the stored doc and the actor's REAL name.
function _pushText(n, actorName, privileged) {
  const who = _clip(actorName || 'Someone', 40);
  const t = n.type || 'system';
  const custom = privileged ? _clip(n.body || n.message || '', 180) : '';
  switch (t) {
    case 'message':        return ['💬 ' + who, n.preview ? _clip(n.preview, 140) : 'Sent you a message'];
    case 'like':           return ['❤️ Post liked', who + ' liked your post'];
    case 'comment':        return ['💬 New comment', n.commentText ? who + ': "' + _clip(n.commentText, 100) + '"' : who + ' commented on your post'];
    case 'reply':          return ['↩️ New reply', who + ' replied to your comment'];
    case 'follow':         return ['👤 New follower', who + ' started following you'];
    case 'friendRequest':  return ['🦋 Friend request', who + ' sent you a friend request'];
    case 'friendAccepted': return ['✅ Friend request accepted', who + ' accepted your friend request'];
    case 'familyInvite':   return ['❤️ Family request', who + ' sent you a Family request'];
    case 'familyAccepted': return ['❤️ Family request accepted', 'You and ' + who + ' are now Family'];
    case 'familyDeclined': return ['Family request', who + ' declined your Family request'];
    case 'mention':        return ['@ You were mentioned', who + ' mentioned you'];
    case 'tag':            return ['🏷️ You were tagged', who + ' tagged you in a post'];
    case 'repost':         return ['🔄 Post reposted', who + ' reposted your post'];
    case 'wallPost':       return ['📝 New wall post', who + ' posted on your wall'];
    case 'game_challenge': return ['🎮 Game challenge', who + ' challenged you' + (n.game ? ' to ' + _clip(n.game, 40) : '')];
    case 'live':           return ['🔴 ' + who + ' is live', _clip(n.roomTitle || 'Tap to watch', 120)];
    case 'announcement':   return ['📢 Announcement', custom || 'New announcement on Shadow Nexus Social'];
    default:
      if (privileged && n.fromName === 'Shadow Nexus TV') return ['📺 Shadow Nexus TV', custom || 'Update from Shadow Nexus TV'];
      return ['🔔 Shadow Nexus Social', custom || 'You have a new notification'];
  }
}

// Send to every token; returns { sent, dead: [tokens to remove] }.
async function _fcmSendAll(token, tokens, data) {
  const url = `https://fcm.googleapis.com/v1/projects/${FIRESTORE_PROJECT_ID}/messages:send`;
  const strData = {};
  for (const [k, v] of Object.entries(data)) strData[k] = String(v == null ? '' : v);
  let sent = 0; const dead = [];
  await Promise.all(tokens.map(async (t) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      // Data-only: the service worker draws the notification itself (no doubles).
      body: JSON.stringify({ message: {
        token: t, data: strData,
        webpush: { headers: { Urgency: 'high', TTL: '86400' } },
      } }),
    }).catch(() => null);
    if (res && res.ok) { sent++; return; }
    if (!res) return;
    const err = await res.json().catch(() => ({}));
    const code = (err.error && (err.error.details || []).map(d => d.errorCode).find(Boolean)) || (err.error && err.error.status) || '';
    if (res.status === 404 || code === 'UNREGISTERED' || (res.status === 400 && /INVALID_ARGUMENT/.test(code))) dead.push(t);
  }));
  return { sent, dead };
}

// Tokens live in users/{uid}/private/account (PRIVACY-001); older ones may
// still be on the public users/{uid} doc until the member's data is moved.
async function _pushToUser(gTok, targetUid, user, data) {
  const priv = await _adminGet(gTok, `users/${targetUid}/private/account`).catch(() => null);
  const privTokens = (priv && Array.isArray(priv.data.fcmTokens)) ? priv.data.fcmTokens : [];
  const pubTokens  = Array.isArray(user.fcmTokens) ? user.fcmTokens : [];
  const tokens = Array.from(new Set(privTokens.concat(pubTokens).filter(t => typeof t === 'string' && t)));
  if (!tokens.length) return { sent: 0, tokens: 0, removed: 0 };
  const r = await _fcmSendAll(gTok, tokens.slice(0, 20), data);
  if (r.dead.length) {
    const rm = path => ({ transform: {
      document: _docName(path),
      fieldTransforms: [{ fieldPath: 'fcmTokens', removeAllFromArray: { values: r.dead.map(s => ({ stringValue: s })) } }],
    } });
    const writes = [];
    if (privTokens.some(t => r.dead.includes(t))) writes.push(rm(`users/${targetUid}/private/account`));
    if (pubTokens.some(t => r.dead.includes(t)))  writes.push(rm('users/' + targetUid));
    if (writes.length) await _adminCommit(gTok, writes);
  }
  return { sent: r.sent, tokens: tokens.length, removed: r.dead.length };
}

async function handlePushNotify(request, env, cors, sec) {
  if (request.method !== 'POST') return _pushJson({ error: 'Method not allowed' }, 405, cors, sec);
  let caller;
  try { caller = await _requireAuth(request, env); }
  catch (e) { return _pushJson({ error: e.message }, e.status || 401, cors, sec); }
  if (!_pushServiceAccount(env)) return _pushJson({ ok: false, configured: false, error: 'Push not configured' }, 503, cors, sec);

  const body = await request.json().catch(() => ({}));
  const targetUid = String(body.targetUid || '');
  const notifId   = String(body.notifId || '');
  const idOk = s => /^[A-Za-z0-9_-]{1,128}$/.test(s);
  if (!idOk(targetUid) || !idOk(notifId)) return _pushJson({ error: 'targetUid and notifId required' }, 400, cors, sec);
  if (targetUid === caller) return _pushJson({ ok: true, sent: 0, skipped: 'self' }, 200, cors, sec);

  try {
    const gTok = await _googleAccessToken(env);
    const nPath = `notifications/${targetUid}/items/${notifId}`;
    const nDoc = await _adminGet(gTok, nPath);
    if (!nDoc) return _pushJson({ error: 'Notification not found' }, 404, cors, sec);
    const n = nDoc.data;
    if ((n.actorUid || n.fromUid) !== caller) return _pushJson({ error: 'Forbidden: not your notification' }, 403, cors, sec);
    if (n.pushSentAt) return _pushJson({ ok: true, sent: 0, skipped: 'already' }, 200, cors, sec);
    const created = typeof n.createdAt === 'number' ? n.createdAt : 0;
    if (!created || Date.now() - created > PUSH_MAX_AGE_MS) return _pushJson({ error: 'Notification too old' }, 410, cors, sec);

    const [uDoc, aDoc] = await Promise.all([_adminGet(gTok, 'users/' + targetUid), _adminGet(gTok, 'users/' + caller)]);
    const actor = (aDoc && aDoc.data) || {};
    const privileged = actor.role === 'founder' || actor.role === 'moderator' || actor.role === 'admin';
    if (!privileged && !_pushRateOk('n:' + caller, PUSH_RATE_PER_MIN)) return _pushJson({ error: 'Too many pushes — slow down' }, 429, cors, sec);
    if (!uDoc) return _pushJson({ ok: true, sent: 0, skipped: 'no-user' }, 200, cors, sec);
    const user = uDoc.data;
    if (Array.isArray(user.blockedUsers) && user.blockedUsers.includes(caller)) return _pushJson({ ok: true, sent: 0, skipped: 'blocked' }, 200, cors, sec);
    const prefKey = PUSH_PREF_KEY[n.type];
    if (prefKey && user.notifPrefs && user.notifPrefs[prefKey] === false) return _pushJson({ ok: true, sent: 0, skipped: 'prefs' }, 200, cors, sec);

    // Claim the notification first so two calls can never both send it.
    const claimed = await _adminCommit(gTok, [{
      update: { name: _docName(nPath), fields: { pushSentAt: { timestampValue: new Date().toISOString() } } },
      updateMask: { fieldPaths: ['pushSentAt'] },
      currentDocument: { updateTime: nDoc.updateTime },
    }]);
    if (!claimed) return _pushJson({ ok: true, sent: 0, skipped: 'already' }, 200, cors, sec);

    const actorName = actor.displayName || actor.username || n.fromName || 'Someone';
    const [title, text] = _pushText(n, actorName, privileged);
    const r = await _pushToUser(gTok, targetUid, user, {
      title, body: text, type: n.type || 'system', notifId,
      fromUid: caller, roomId: n.roomId || '', tag: 'snx-' + (n.type || 'system') + '-' + (n.type === 'message' ? caller : notifId),
    });
    return _pushJson({ ok: true, ...r }, 200, cors, sec);
  } catch (e) {
    return _pushJson({ ok: false, configured: e.configured !== false, error: e.message }, e.status || 500, cors, sec);
  }
}

async function handlePushTest(request, env, cors, sec) {
  if (request.method !== 'POST') return _pushJson({ error: 'Method not allowed' }, 405, cors, sec);
  let caller;
  try { caller = await _requireAuth(request, env); }
  catch (e) { return _pushJson({ error: e.message }, e.status || 401, cors, sec); }
  if (!_pushServiceAccount(env)) return _pushJson({ ok: false, configured: false, error: 'Push not configured' }, 503, cors, sec);
  if (!_pushRateOk('t:' + caller, PUSH_TEST_PER_MIN)) return _pushJson({ error: 'Too many tests — wait a minute' }, 429, cors, sec);
  try {
    const gTok = await _googleAccessToken(env);
    const uDoc = await _adminGet(gTok, 'users/' + caller);
    if (!uDoc) return _pushJson({ ok: true, sent: 0, tokens: 0 }, 200, cors, sec);
    const r = await _pushToUser(gTok, caller, uDoc.data, {
      title: '🔔 Test notification', body: 'Push notifications are working on this device.',
      type: 'test', fromUid: '', roomId: '', notifId: '', tag: 'snx-test',
    });
    return _pushJson({ ok: true, ...r }, 200, cors, sec);
  } catch (e) {
    return _pushJson({ ok: false, configured: e.configured !== false, error: e.message }, e.status || 500, cors, sec);
  }
}


// ═════════════════════════════════════════════════════════════════════════════
// ── ADMIN: DELETE A MEMBER'S LOGIN (BUILD SNS-2026-ADMIN-DEL-001) ────────────
//   POST /admin/delete-user  { idToken, targetUid }
//   (idToken may also come as Authorization: Bearer <idToken>)
//   Founder only — checked here from users/{caller}.role with the service
//   account, never trusted from the request. Deletes the Firebase Auth account
//   of targetUid; the Founder's browser then removes the member's Firestore
//   data (allowed by the rules). Refuses to delete the caller or any Founder.
//   An account that is already gone from Auth counts as success, so a cleanup
//   that was interrupted can be finished by pressing Delete again.
//   Uses the same FCM_SERVICE_ACCOUNT secret as push; without it → 503 and
//   nothing is deleted.
// ═════════════════════════════════════════════════════════════════════════════
async function handleAdminDeleteUser(request, env, cors, sec) {
  const body = await request.json().catch(() => ({}));
  const authHeader = request.headers.get('Authorization') || '';
  const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : String(body.idToken || '');
  const targetUid = String(body.targetUid || '');

  if (!idToken) return _pushJson({ error: 'Authentication required' }, 401, cors, sec);
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(targetUid)) return _pushJson({ error: 'targetUid required' }, 400, cors, sec);
  if (!env.FIREBASE_WEB_API_KEY) return _pushJson({ error: 'Auth service not configured' }, 503, cors, sec);

  let caller;
  try { caller = await _fbVerifyToken(env, idToken); }
  catch (e) { return _pushJson({ error: e.message }, e.status || 401, cors, sec); }

  if (!_pushServiceAccount(env)) {
    return _pushJson({ error: 'Account deletion is not set up on the server yet (missing service-account key)', configured: false }, 503, cors, sec);
  }
  if (targetUid === caller) return _pushJson({ error: 'You cannot delete your own account here' }, 400, cors, sec);

  try {
    const gTok = await _googleAccessToken(env);
    const [me, target] = await Promise.all([_adminGet(gTok, 'users/' + caller), _adminGet(gTok, 'users/' + targetUid)]);
    if (!me || me.data.role !== 'founder') return _pushJson({ error: 'Forbidden: Founder access required' }, 403, cors, sec);
    if (target && target.data.role === 'founder') return _pushJson({ error: 'A Founder account cannot be deleted' }, 403, cors, sec);

    const res = await fetch(`https://identitytoolkit.googleapis.com/v1/projects/${FIRESTORE_PROJECT_ID}/accounts:delete`, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + gTok, 'Content-Type': 'application/json' },
      body: JSON.stringify({ localId: targetUid }),
    }).catch(() => null);
    if (!res) return _pushJson({ error: 'Firebase Auth unreachable' }, 502, cors, sec);
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      const msg = (err.error && err.error.message) || ('status ' + res.status);
      if (/USER_NOT_FOUND/.test(msg)) {
        return _pushJson({ ok: true, deleted: false, alreadyGone: true }, 200, cors, sec);
      }
      return _pushJson({ error: 'Could not delete the login: ' + msg }, 502, cors, sec);
    }
    console.log('[admin/delete-user] auth account deleted', targetUid, 'by', caller);
    return _pushJson({ ok: true, deleted: true }, 200, cors, sec);
  } catch (e) {
    return _pushJson({ error: e.message }, e.status || 500, cors, sec);
  }
}

export default {
  async fetch(request, env, ctx) {
    const url    = new URL(request.url);
    const origin = request.headers.get('Origin') || '';
    const cors   = corsHeaders(origin);
    const sec    = securityHeaders();

    // OPTIONS preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: mergeHeaders(cors, sec) });
    }

    // ── Admin endpoints ──
    if (url.pathname === '/admin/delete-user' && request.method === 'POST') return handleAdminDeleteUser(request, env, cors, sec);

    // ── Broadcast Destination Manager (Founder only) ──
    if (url.pathname === '/broadcast/destinations') {
      if (request.method === 'GET')  return handleBroadcastList(request, env, cors, sec);
      if (request.method === 'POST') return handleBroadcastCreate(request, env, cors, sec);
    }
    const bdMatch = url.pathname.match(/^\/broadcast\/destinations\/([^/]+)$/);
    if (bdMatch) {
      const destId = bdMatch[1];
      if (request.method === 'PATCH')  return handleBroadcastUpdate(request, env, cors, sec, destId);
      if (request.method === 'DELETE') return handleBroadcastDelete(request, env, cors, sec, destId);
    }

    // ── Broadcast Control Plane (Founder only — proxies to snx-broadcast service) ──
    if (url.pathname === '/broadcast/start'  && request.method === 'POST') return handleBroadcastStart(request, env, cors, sec);
    if (url.pathname === '/broadcast/stop'   && request.method === 'POST') return handleBroadcastStop(request, env, cors, sec);
    if (url.pathname === '/broadcast/status' && request.method === 'GET')  return handleBroadcastStatus(request, env, cors, sec);

    // ── SNX Live endpoints (production — self-hosted mediasoup) ──
    if (url.pathname === '/snx-live/room')         return handleSnxLiveRoom(request, env, cors, sec);
    if (url.pathname === '/snx-live/token')        return handleSnxLiveToken(request, env, cors, sec);
    if (url.pathname === '/snx-live/status')       return handleSnxLiveStatus(request, env, cors, sec);
    // REPLAY-001: live replays (LiveKit records into R2)
    if (url.pathname === '/snx-live/record/start')   return handleReplayStart(request, env, cors, sec);
    if (url.pathname === '/snx-live/record/stop')    return handleReplayStop(request, env, cors, sec);
    if (url.pathname === '/snx-live/replay')         return handleReplayCheck(request, env, cors, sec);
    if (url.pathname === '/snx-live/replay/discard') return handleReplayDiscard(request, env, cors, sec);
    // MUX-001: video uploads through Mux
    if (url.pathname === '/mux/status')            return handleMuxStatus(request, env, cors, sec);
    if (url.pathname === '/mux/upload')            return handleMuxUploadCreate(request, env, cors, sec);
    { const mm = url.pathname.match(/^\/mux\/upload\/([A-Za-z0-9_-]{6,128})$/);
      if (mm) return handleMuxUploadCheck(request, env, cors, sec, mm[1]); }
    if (url.pathname === '/snx-live/remove-guest') return handleSnxLiveRemoveGuest(request, env, cors, sec);
    if (url.pathname === '/snx-live/turn')         return handleSnxLiveTurn(request, env, cors, sec);

    // ── LiveKit endpoints (DEPRECATED — emergency rollback only) ──
    if (url.pathname === '/livekit-room')     return handleLiveKitRoom(request, env, cors, sec);
    if (url.pathname === '/livekit-token')    return handleLiveKitToken(request, env, cors, sec);
    if (url.pathname === '/turn-credentials') return handleTurnCredentials(request, env, cors, sec);

    // ── Chunked / resumable upload endpoints ──
    if (url.pathname === '/upload-chunk')    return handleUploadChunk(request, env, cors, sec);
    if (url.pathname === '/upload-complete') return handleUploadComplete(request, env, cors, sec);


    // ── TV Media endpoints (Founder only) ──
    if (url.pathname === '/tv/upload-media-library') return handleTvUploadLibrary(request, env, cors, sec);
    if (url.pathname === '/tv/upload-media') return handleTvUpload(request, env, cors, sec);
    if (url.pathname === '/tv/delete-media') return handleTvDeleteMedia(request, env, cors, sec);

    // ── Owner-scoped R2 delete (members deleting their own files) ──
    if (url.pathname === '/r2/delete') return handleR2Delete(request, env, cors, sec);

    // ── Push notifications (FCM HTTP v1) ──
    if (url.pathname === '/push/status') return handlePushStatus(request, env, cors, sec);
    if (url.pathname === '/push/notify') return handlePushNotify(request, env, cors, sec);
    if (url.pathname === '/push/test')   return handlePushTest(request, env, cors, sec);


    // ── Supabase proxy endpoints (Music Hub 2.0) ──
    if (url.pathname === '/supabase-upload') return handleSupabaseUpload(request, env, cors, sec);
    if (url.pathname === '/supabase-delete') return handleSupabaseDelete(request, env, cors, sec);

    // ── POST /upload-music | /upload-artwork | /upload-theme ─────────────────
    // Shared handler for audio, artwork, and theme background uploads.
    // The client sends: Authorization: Bearer <idToken>, file, path (the full R2 key)
    // Path must start with an allowed prefix for the authenticated user.
    if (request.method === 'POST' && (url.pathname === '/upload-music' || url.pathname === '/upload-artwork' || url.pathname === '/upload-theme')) {
      // ── Verify Firebase ID token ────────────────────────────────────────────
      let musicUid;
      try { musicUid = await _requireAuth(request, env); }
      catch (e) {
        return new Response(JSON.stringify({ error: e.message }), {
          status: e.status || 401, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
        });
      }

      let formData;
      try { formData = await request.formData(); }
      catch (e) {
        return new Response(JSON.stringify({ error: 'Invalid form data: ' + e.message }), {
          status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
        });
      }

      const file    = formData.get('file');
      const reqPath = (formData.get('path') || '').replace(/\.\./g, '');  // strip traversal

      if (!file || typeof file === 'string') {
        return new Response(JSON.stringify({ error: 'No file received' }), {
          status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
        });
      }

      // Enforce: path must be scoped to the AUTHENTICATED user.
      // Allowed prefixes cover audio, artwork, and theme asset storage.
      // Uses server-verified UID — ignores any uid sent in the form body.
      const musicAllowedPrefixes = [
        `profiles/${musicUid}/music/`,
        `music/${musicUid}/`,
        `radio/${musicUid}/`,
        `users/${musicUid}/`,
        `themes/${musicUid}/`,
        `posts/${musicUid}/`,
      ];
      if (!reqPath || !musicAllowedPrefixes.some(p => reqPath.startsWith(p))) {
        return new Response(JSON.stringify({ error: 'Invalid path: must start with an allowed prefix for your account' }), {
          status: 403, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
        });
      }

      // MIME validation — audio and image allowed.
      let mime = file.type || '';
      const extMime = mimeFromExt(file.name);
      if (!mime || mime === 'application/octet-stream') mime = extMime || mime;
      else if (extMime && mime.startsWith('video/') && extMime.startsWith('audio/')) mime = extMime;

      if (
        !mime.startsWith('audio/') &&
        !mime.startsWith('image/') &&
        mime !== 'application/octet-stream'
      ) {
        return new Response(JSON.stringify({ error: `Only audio or image files are allowed for this upload endpoint. Got: ${file.type}` }), {
          status: 415, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
        });
      }

      const buffer = await file.arrayBuffer();
      const sizeLimit = mime.startsWith('image/') ? MAX_SIZE_IMAGE
                      : mime.startsWith('video/') ? MAX_SIZE_VIDEO
                      : MAX_SIZE_AUDIO;
      if (buffer.byteLength > sizeLimit) {
        const limitMB = Math.round(sizeLimit / 1024 / 1024);
        return new Response(JSON.stringify({ error: `File too large (max ${limitMB} MB for this type)` }), {
          status: 413, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
        });
      }

      const cleanMime = (mime || 'audio/mpeg').split(';')[0].trim();
      try {
        await env.BUCKET.put(reqPath, buffer, {
          httpMetadata:   { contentType: cleanMime },
          customMetadata: { uploaderUid: musicUid, originalName: file.name }
        });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'R2 upload failed: ' + e.message }), {
          status: 500, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
        });
      }

      const publicUrl = `https://yellow-term-11e6.nthntjrn.workers.dev/${reqPath}`;
      return new Response(JSON.stringify({ url: publicUrl, key: reqPath }), {
        status: 200,
        headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
      });
    }

    // ── DELETE /{key}: delete a file from R2 (called when user deletes a song) ──
    // Requires: Authorization: Bearer <firebase-id-token>
    // Key must belong to the authenticated user (namespace enforced server-side).
    if (request.method === 'DELETE') {
      // ── Verify Firebase ID token ──────────────────────────────────────────
      let deleteUid;
      try { deleteUid = await _requireAuth(request, env); }
      catch (e) {
        return new Response(JSON.stringify({ error: e.message }), {
          status: e.status || 401, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
        });
      }

      // url.pathname is already decoded by the URL constructor; slice off the leading '/'
      const key = url.pathname.slice(1);
      if (!key) {
        return new Response(JSON.stringify({ error: 'key is required' }), {
          status: 400, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
        });
      }

      // Enforce ownership: only delete files under the caller's namespace
      const deleteKeyOwned = key.startsWith(`${deleteUid}/`)
                          || key.startsWith(`profiles/${deleteUid}/`)
                          || key.startsWith(`videos/${deleteUid}/`)
                          || key.startsWith(`music/${deleteUid}/`)
                          || key.startsWith(`posts/${deleteUid}/`)
                          || key.startsWith(`radio/${deleteUid}/`)
                          || key.startsWith(`themes/${deleteUid}/`)
                          || key.startsWith(`users/${deleteUid}/`)
      if (!deleteKeyOwned) {
        return new Response(JSON.stringify({ error: 'Forbidden: key does not belong to your account' }), {
          status: 403, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
        });
      }

      try {
        await env.BUCKET.delete(key);
        console.log(`[DELETE] Deleted key=${key} uid=${deleteUid}`);
        return new Response(JSON.stringify({ deleted: true, key }), {
          status: 200,
          headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
        });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'R2 delete failed: ' + e.message }), {
          status: 500, headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
        });
      }
    }

    // ── GET: serve a file from R2 (CDN delivery) ──────────────────────────────
    if (request.method === 'GET') {
      const key = url.pathname.slice(1);
      if (!key) {
        return new Response('Shadow Nexus Upload Worker — OK ⚡', {
          status: 200,
          headers: mergeHeaders(cors, sec, { 'Content-Type': 'text/plain' })
        });
      }

      try {
        const rangeHeader = request.headers.get('Range');

        // Range request (audio/video seeking) — fetch only the requested byte slice.
        // R2 getRange() returns a partial object so we never stream the whole file.
        if (rangeHeader) {
          // Parse "bytes=start-end" — end is optional (means "to EOF")
          const m = rangeHeader.match(/^bytes=(\d+)-(\d*)$/);
          if (!m) {
            return new Response('Invalid Range header', {
              status: 416,
              headers: mergeHeaders(cors, sec, { 'Content-Type': 'text/plain' })
            });
          }

          // First, fetch the object HEAD to get total size.
          const head = await env.BUCKET.head(key);
          if (!head) {
            return new Response('Not found', { status: 404, headers: mergeHeaders(cors, sec) });
          }
          const totalSize = head.size;
          const start = parseInt(m[1], 10);
          const end   = m[2] !== '' ? parseInt(m[2], 10) : totalSize - 1;

          if (start > end || start >= totalSize) {
            return new Response('Range Not Satisfiable', {
              status: 416,
              headers: mergeHeaders(cors, sec, {
                'Content-Range': `bytes */${totalSize}`,
                'Content-Type': 'text/plain',
              })
            });
          }

          const clampedEnd = Math.min(end, totalSize - 1);
          const chunkSize  = clampedEnd - start + 1;

          const obj = await env.BUCKET.get(key, { range: { offset: start, length: chunkSize } });
          if (!obj) {
            return new Response('Not found', { status: 404, headers: mergeHeaders(cors, sec) });
          }

          const mime = head.httpMetadata?.contentType || 'application/octet-stream';
          const headers = new Headers(mergeHeaders(cors, sec));
          headers.set('Content-Type',   mime);
          headers.set('Content-Range',  `bytes ${start}-${clampedEnd}/${totalSize}`);
          headers.set('Content-Length', String(chunkSize));
          headers.set('Accept-Ranges',  'bytes');
          headers.set('Cache-Control',  'public, max-age=31536000, immutable');
          if (head.httpEtag) headers.set('ETag', head.httpEtag);
          headers.set('X-Robots-Tag',  'noindex, nofollow');

          return new Response(obj.body, { status: 206, headers });
        }

        // Full-file request (no Range header)
        const obj = await env.BUCKET.get(key);
        if (!obj) {
          return new Response('Not found', {
            status: 404,
            headers: mergeHeaders(cors, sec)
          });
        }

        const mime = obj.httpMetadata?.contentType || 'application/octet-stream';
        const headers = new Headers(mergeHeaders(cors, sec));
        headers.set('Content-Type', mime);
        // Long-lived immutable cache for media files (files are content-addressed)
        headers.set('Cache-Control', 'public, max-age=31536000, immutable');
        headers.set('Accept-Ranges', 'bytes');
        if (obj.size != null) headers.set('Content-Length', String(obj.size));
        if (obj.httpEtag) headers.set('ETag', obj.httpEtag);
        // Bot protection hint (actual blocking via Cloudflare Bot Management)
        headers.set('X-Robots-Tag', 'noindex, nofollow');

        return new Response(obj.body, { status: 200, headers });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Fetch error: ' + e.message }), {
          status: 500,
          headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
        });
      }
    }

    // ── POST /: generic upload (profile pics, posts, messages, music, etc.) ────
    // Requires: Authorization: Bearer <firebase-id-token>
    //
    // Optional FormData field "path": a caller-supplied R2 key.
    //   - Must start with one of the allowed prefixes for the authenticated user.
    //   - If omitted the server generates {uid}/{timestamp}-{random}.{ext}.
    //
    // The UID stored in R2 metadata and the key namespace always comes from the
    // verified Firebase token — the client-supplied "uid" FormData field is ignored.
    if (request.method !== 'POST') {
      return new Response('Method not allowed', {
        status: 405,
        headers: mergeHeaders(cors, sec)
      });
    }

    // ── Verify Firebase ID token ──────────────────────────────────────────────
    let userUid;
    try { userUid = await _requireAuth(request, env); }
    catch (e) {
      return new Response(JSON.stringify({ error: e.message }), {
        status: e.status || 401,
        headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
      });
    }

    let formData;
    try { formData = await request.formData(); }
    catch (e) {
      return new Response(JSON.stringify({ error: 'Invalid form data: ' + e.message }), {
        status: 400,
        headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
      });
    }

    const file = formData.get('file');

    if (!file || typeof file === 'string') {
      return new Response(JSON.stringify({ error: 'No file received' }), {
        status: 400,
        headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
      });
    }

    // ── MIME determination ────────────────────────────────────────────────────
    // Some mobile browsers report video/webm for audio recordings;
    // override based on file extension when that happens.
    let mime = file.type || '';
    const extMime = mimeFromExt(file.name);
    if (!mime || mime === 'application/octet-stream') {
      mime = extMime || mime;
    } else if (extMime && mime.startsWith('video/') && extMime.startsWith('audio/')) {
      mime = extMime;
    }

    if (!isAllowedType(mime)) {
      return new Response(JSON.stringify({ error: `File type not supported: ${file.type} (${file.name})` }), {
        status: 415,
        headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
      });
    }

    const buffer = await file.arrayBuffer();
    // Per-type size limits enforced server-side
    const cleanMime = mime.split(';')[0].trim();
    const sizeLimit = cleanMime.startsWith('image/') ? MAX_SIZE_IMAGE
                    : cleanMime.startsWith('video/') ? MAX_SIZE_VIDEO
                    : MAX_SIZE_AUDIO;
    if (buffer.byteLength > sizeLimit) {
      const limitMB = Math.round(sizeLimit / 1024 / 1024);
      return new Response(JSON.stringify({ error: `File too large (max ${limitMB} MB for this type)` }), {
        status: 413,
        headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
      });
    }

    // ── Determine final R2 key ────────────────────────────────────────────────
    const ext = (file.name.split('.').pop() || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '');
    const defaultKey = `${userUid}/${Date.now()}-${Math.random().toString(16).slice(2)}.${ext}`;

    // Accept a caller-supplied path but validate ownership — prevents cross-user writes.
    let key = defaultKey;
    const callerPath = (formData.get('path') || '').replace(/\.\./g, '').trim();
    if (callerPath) {
      const keyAllowedPrefixes = [
        `${userUid}/`,
        `profiles/${userUid}/`,
        `videos/${userUid}/`,
        `music/${userUid}/`,
        `posts/${userUid}/`,
        `radio/${userUid}/`,
        `themes/${userUid}/`,
        `users/${userUid}/`,
      ];
      if (!keyAllowedPrefixes.some(p => callerPath.startsWith(p))) {
        return new Response(JSON.stringify({ error: 'Forbidden: path does not belong to your account' }), {
          status: 403,
          headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
        });
      }
      key = callerPath;
    }

    try {
      await env.BUCKET.put(key, buffer, {
        httpMetadata:   { contentType: cleanMime },
        customMetadata: { uploaderUid: userUid, originalName: file.name }
      });
    } catch (e) {
      return new Response(JSON.stringify({ error: 'R2 upload failed: ' + e.message }), {
        status: 500,
        headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
      });
    }

    // ── Return public CDN URL (stored in Firebase, served via Cloudflare CDN) ──
    const publicUrl = `https://yellow-term-11e6.nthntjrn.workers.dev/${key}`;
    return new Response(JSON.stringify({ url: publicUrl, key }), {
      status: 200,
      headers: mergeHeaders(cors, sec, { 'Content-Type': 'application/json' })
    });

  }, // end async fetch
}; // end export default
