/**
 * Shadow Nexus Social — Live System
 * live.js  (SNS-2026-LIVE-010)
 *
 * ONE canonical Live engine for Shadow Nexus Social.
 * ES module — loaded as <script type="module"> in index.html.
 *
 * Firebase paths (RTDB):
 *   liveRooms/{roomId}                        — room metadata
 *   liveSignaling/{roomId}/{viewerId}         — WebRTC signaling (normal viewers)
 *   liveSignaling/{roomId}/{viewerId}/hostCandidates/{key}   — host ICE (keyed)
 *   liveSignaling/{roomId}/{viewerId}/viewerCandidates/{key} — viewer ICE (keyed)
 *   livePresence/{roomId}/{viewerId}          — viewer presence
 *   liveChats/{roomId}/{msgId}                — chat messages
 *   guestSignaling/{roomId}/{guestUid}        — GUEST BOX WebRTC signaling (separate)
 *   guestSignaling/{roomId}/{guestUid}/offer             — host → guest SDP offer
 *   guestSignaling/{roomId}/{guestUid}/answer            — guest → host SDP answer
 *   guestSignaling/{roomId}/{guestUid}/hostCandidates/{key}  — host ICE for guest
 *   guestSignaling/{roomId}/{guestUid}/guestCandidates/{key} — guest ICE to host
 *
 * FIXES (SNS-2026-LIVE-004):
 *   - HOST+VIEWER: ICE candidates now use Firebase push() keys — no array overwrites
 *   - HOST+VIEWER: applied candidate IDs tracked with Set() — each applied exactly once
 *   - HOST: viewer ICE candidates queued until setRemoteDescription completes
 *   - HOST: [LIVE-HOST] viewer-ready checkpoint added
 *   - VIEWER: 30-second connection timeout → "Unable to connect" with Retry / Leave
 *   - VIEWER: Retry cleanly destroys failed peer and restarts signaling (no page reload)
 *   - VIEWER: _setViewerStatus extended with NEGOTIATING state
 *   - VIEWER: connTimeout cleared in _cleanupViewer
 *   - ALL: checkpoint labels match spec exactly
 *
 * FIXES (SNS-2026-LIVE-008):
 *   - PART 5 (complete): _fetchTurnConfig() added — fetches short-lived TURN
 *     credentials from /turn-credentials on the Cloudflare Worker (backed by
 *     LiveKit RTCService/GetICEServers). Called once at host _startLive() and
 *     once at guest _guestJoinAsViewer(). Credentials never hardcoded.
 *     Falls back to STUN-only silently if the fetch fails.
 *   - upload-worker.js: /turn-credentials endpoint added (handleTurnCredentials).
 *     Requires LIVEKIT_API_KEY + LIVEKIT_API_SECRET Worker secrets (already set).
 *     Requires Firebase ID token — unauthenticated callers get 401.
 *     Returns short-lived ICE servers with private, max-age=3000 Cache-Control.
 *
 * FIXES (SNS-2026-LIVE-007):
 *   - PART 1:  Production version tag updated to LIVE-006 in index.html.
 *   - PART 3:  Black-box ontrack race fixed. setGuestStream() is now called only
 *              after a live video track (readyState !== 'ended') exists in the
 *              remote stream. Per-UID remote streams are assembled additively as
 *              tracks arrive. Duplicate track insertion prevented. If only audio
 *              arrives first the box stays in CONNECTING state.
 *   - PART 4:  Host-only Remove Guest button added to each guest box.
 *              Uses existing _hostCleanupGuest(). Guests and plain viewers cannot
 *              see or trigger this control.
 *   - PART 5:  TURN configuration hook added to _ICE_CONFIG via window.__snxTurnConfig.
 *              STUN fallback preserved. No credentials hardcoded.
 *   - PART 6:  Guest media constraints already include echoCancellation,
 *              noiseSuppression, autoGainControl. Verified local guest preview
 *              video element is muted. No duplicate remote audio elements.
 *
 * FIXES (SNS-2026-LIVE-006):
 *   - GUEST BOX WEBRTC HANDOFF (SNX-GUEST-001):
 *     Full accepted-guest → media → WebRTC → signaling → host ontrack → box manager
 *     chain implemented. Supports up to 4 simultaneous guests.
 *     Separate guestSignaling path — does NOT touch liveSignaling.
 *     Each guest has isolated RTCPeerConnection, signaling listeners, ICE tracking.
 *     Host creates offer; guest acquires camera/mic, sets remote desc, answers.
 *     ICE candidates queued until remoteDescription ready (no silent drops).
 *     Host ontrack fires → window.snxBoxManager.addGuest / setGuestStream.
 *     Guest cleanup is isolated — other guests/viewers stay connected.
 *
 * FIXES (SNS-2026-LIVE-005):
 *   - CRITICAL: RTDB rules now grant read at liveSignaling/{roomId} so host can
 *     enumerate viewers via onValue(liveSignaling/{roomId}). Without this the host
 *     never detected viewerReady and never created the offer — root cause of
 *     "Connecting to Live..." being permanent.
 *   - CRITICAL: RTDB liveRooms write rule simplified — the old cross-reference rule
 *     (.write: root.child(...) == auth.uid) caused permission-denied for viewer
 *     viewerCount writes; replaced with auth != null so any authenticated user can
 *     update non-sensitive live room metadata.
 *   - HOST: added onValue error callback on _startHostWebRTC so RTDB permission
 *     errors surface in console instead of being swallowed.
 *   - HOST: added [LIVE-HOST] room-created checkpoint.
 *   - VIEWER: added [LIVE-VIEWER] signaling-started checkpoint.
 *   - VIEWER: viewerCount write wrapped in try/catch with explicit error log.
 *
 * ARCHITECTURE (SNS-2026-LIVE-010) — SFU MEDIA LAYER:
 *   snx-sfu.js introduces a provider-agnostic SFU façade (window.snxSfu).
 *   When snxSfu is loaded, the host/guest/viewer media paths use LiveKit SFU
 *   instead of direct peer-to-peer RTCPeerConnection.
 *
 *   Firebase/Firestore handles ONLY metadata:
 *     - liveRooms/{roomId}          room metadata + status
 *     - boxRequests                 join requests (Firestore)
 *     - guestRequests/{roomId}      join requests (RTDB backup)
 *     - liveChats/{roomId}          chat messages
 *     - livePresence/{roomId}       viewer presence / count
 *     - guestSignaling/{roomId}     accepted-guest hostEnded signals only
 *
 *   Firebase does NOT carry audio/video.
 *   All WebRTC media goes through the SFU (LiveKit).
 *
 *   SFU provider: LiveKit (wss URL + JWT from Cloudflare Worker)
 *   Fallback: existing direct RTCPeerConnection (P2P) when snxSfu absent.
 */

import {
  ref, set, get, update, remove, push,
  onValue, off, onDisconnect, query, limitToLast, orderByChild, equalTo,
  serverTimestamp,
} from 'https://www.gstatic.com/firebasejs/12.18.0/firebase-database.js';

/* ══════════════════════════════════════════════════════════
   ICE CONFIGURATION
   STUN servers are always present.
   TURN servers are fetched once per session from the Cloudflare
   Worker endpoint /turn-credentials (backed by LiveKit) and stored
   in window.__snxTurnConfig.  _buildIceConfig() merges them in.
   Short-lived credentials (~1 h TTL) are fetched fresh each Live
   session so they are never stale or hardcoded.
════════════════════════════════════════════════════════════ */
const _STUN_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun2.l.google.com:19302' },
];

// Worker base URL — matches the existing upload worker used by the project.
const _WORKER_BASE = 'https://yellow-term-11e6.nthntjrn.workers.dev';

function _buildIceConfig() {
  const turn = window.__snxTurnConfig;
  const extra = Array.isArray(turn) && turn.length ? turn : [];
  return { iceServers: [..._STUN_SERVERS, ...extra] };
}

// Re-evaluated each time a new RTCPeerConnection is created so that
// a late-arriving __snxTurnConfig is picked up automatically.
const _ICE_CONFIG = { iceServers: _STUN_SERVERS };  // kept for backward compat; peers call _buildIceConfig()

/**
 * Fetch short-lived TURN credentials from the Shadow Nexus Cloudflare Worker
 * and store them in window.__snxTurnConfig.
 *
 * Endpoint: GET /snx-live/turn
 * Authentication: Firebase ID token (Bearer)
 * Returns:  { iceServers: [...] }  — coturn HMAC-time-limited credentials.
 *
 * Silently falls back to STUN-only if the request fails — the session
 * still works on same-network; cross-NAT may fail without TURN.
 *
 * NOTE: This replaced the old /turn-credentials endpoint which sourced
 * TURN credentials from LiveKit Cloud's infrastructure.  Self-hosted
 * coturn is now the only TURN provider.
 */
let _turnFetchedAt = 0;          // LIVE-RELAY-001: reuse credentials for 1 h
let _turnFetchPromise = null;
async function _fetchTurnConfig() {
  if (window.__snxTurnConfig && Date.now() - _turnFetchedAt < 3600e3) return;
  if (_turnFetchPromise) return _turnFetchPromise;
  _turnFetchPromise = _fetchTurnConfigNow().finally(() => { _turnFetchPromise = null; });
  return _turnFetchPromise;
}
async function _fetchTurnConfigNow() {
  try {
    const user = _user();
    if (!user) return;

    let idToken = null;
    try {
      const auth = window._snxAuth;
      if (auth && auth.currentUser && typeof auth.currentUser.getIdToken === 'function') {
        idToken = await auth.currentUser.getIdToken();
      }
    } catch (_) {}

    if (!idToken) {
      _log('TURN: no ID token — skipping, STUN-only');
      return;
    }

    // LIVE-RELAY-001: never hold up a live for more than 4 s.
    const ctl = typeof AbortController === 'function' ? new AbortController() : null;
    const tmo = ctl ? setTimeout(() => ctl.abort(), 4000) : null;
    const resp = await fetch(_WORKER_BASE + '/snx-live/turn', {
      method:  'GET',
      headers: { 'Authorization': 'Bearer ' + idToken },
      signal:  ctl ? ctl.signal : undefined,
    }).finally(() => { if (tmo) clearTimeout(tmo); });

    if (!resp.ok) {
      _log('TURN: worker returned ' + resp.status + ' — STUN-only fallback');
      return;
    }

    const data = await resp.json();
    const servers = data.iceServers;
    if (!Array.isArray(servers) || !servers.length) {
      _log('TURN: empty iceServers from worker — STUN-only fallback');
      return;
    }

    // Accept all entries (STUN + TURN) from our own coturn server
    window.__snxTurnConfig = servers;
    _turnFetchedAt = Date.now();
    _log('TURN: configured — ' + servers.length + ' ICE server(s) from self-hosted coturn');
  } catch (e) {
    _log('TURN: fetch failed (' + e.message + ') — STUN-only fallback');
  }
}

/* ══════════════════════════════════════════════════════════
   STALE SESSION DETECTION
════════════════════════════════════════════════════════════ */
const HB_INTERVAL_MS    = 15000;
const STALE_THRESHOLD_MS = 90000;

/* ══════════════════════════════════════════════════════════
   HELPERS
════════════════════════════════════════════════════════════ */
function _log(msg)   { console.log('[SNX-LIVE] ' + msg); }
function _disc(msg)  { console.log('[SNX-LIVE-DISCOVERY] ' + msg); }
function _err(stage, service, op, code, msg) {
  console.error('[SNX-LIVE] ERROR | stage=' + stage + ' svc=' + service + ' op=' + op + ' code=' + code + ' | ' + msg);
}
function _uid()      { return Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
function _esc(s)     {
  return String(s || '')
    .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
    .replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}
function _el(id)     { return document.getElementById(id); }
function _db()       { return window._snxLiveDB || null; }
function _user()     {
  const a = window._snxAuth;
  return (a && a.currentUser) ? a.currentUser : (window._snxCurrentUser || null);
}
function _userData() { return window._snxUserData || {}; }

/* ══════════════════════════════════════════════════════════
   CHECKPOINT LOGGERS
════════════════════════════════════════════════════════════ */
function _hLog(checkpoint, extra) {
  console.log('[LIVE-HOST] ' + checkpoint + (extra !== undefined ? ' = ' + extra : ''));
}
function _vLog(checkpoint, extra) {
  console.log('[LIVE-VIEWER] ' + checkpoint + (extra !== undefined ? ' = ' + extra : ''));
}
function _hErr(checkpoint, err, path, roomId) {
  console.error(
    '[LIVE-HOST] ERROR at ' + checkpoint +
    ' | name=' + (err && err.name) +
    ' | message=' + (err && err.message) +
    (path   ? ' | path='   + path   : '') +
    (roomId ? ' | roomId=' + roomId : '')
  );
}
function _vErr(checkpoint, err, path, roomId, viewerId) {
  console.error(
    '[LIVE-VIEWER] ERROR at ' + checkpoint +
    ' | name=' + (err && err.name) +
    ' | message=' + (err && err.message) +
    (path     ? ' | path='     + path     : '') +
    (roomId   ? ' | roomId='   + roomId   : '') +
    (viewerId ? ' | viewerId=' + viewerId : '')
  );
}

/* ══════════════════════════════════════════════════════════
   SHARED ACTIVE-ROOM FILTER
════════════════════════════════════════════════════════════ */
function _filterActiveRooms(allRoomsVal) {
  const now       = Date.now();
  const allRooms  = Object.values(allRoomsVal || {});

  const totalRecords = allRooms.length;
  const statusLive   = allRooms.filter(r => r && r.status === 'live');

  const fresh = statusLive.filter(r => {
    const hb   = r.lastHeartbeat || r.hostHb || r.startedAt || 0;
    const age  = now - hb;
    return age < STALE_THRESHOLD_MS;
  });
  const staleCount = statusLive.length - fresh.length;

  const byHost = new Map();
  fresh.forEach(r => {
    const existing = byHost.get(r.hostId);
    if (!existing || (r.startedAt || 0) > (existing.startedAt || 0)) {
      byHost.set(r.hostId, r);
    }
  });
  const dupCount = fresh.length - byHost.size;

  const result = [...byHost.values()].sort((a, b) => (b.viewerCount || 0) - (a.viewerCount || 0));

  _disc('total room records: '   + totalRecords);
  _disc('status-live rooms: '    + statusLive.length);
  _disc('stale rooms: '          + staleCount);
  _disc('duplicate hosts: '      + dupCount);
  _disc('final displayed lives: '+ result.length);

  return result;
}

window._snxLiveFilterActiveRooms = _filterActiveRooms;

/* ── [LIVE-FIX-001] Live-room list and clean-up ─────────────────────────────
   Every room ever started stays in liveRooms (717 by Dec 2026, 715 ended), and
   the hub, the feed banner and the TV studio each downloaded all of them to
   find the one or two that are live. This asks for status == 'live' only.
   (Needs ".indexOn": ["status"] on liveRooms in database.rules.json; without
   the index the SDK still works but filters on the device.) */
function _liveRoomsQuery(db) {
  return query(ref(db, 'liveRooms'), orderByChild('status'), equalTo('live'));
}
window._snxLiveRoomsQuery = _liveRoomsQuery;

// Clean-up helpers live in index.html (always loaded; live.js loads only
// when the Live page opens): window._snxLiveRoomIsOld / _snxLiveRemoveRoom.

// Host: remove your own rooms that ended more than a day ago. Runs when you
// go live — reads only your own rooms.
async function _cleanupOwnOldRooms(userId, db) {
  try {
    const snap = await get(query(ref(db, 'liveRooms'), orderByChild('hostId'), equalTo(userId)));
    if (!snap.exists()) return 0;
    const isOld = window._snxLiveRoomIsOld, rm = window._snxLiveRemoveRoom;
    if (typeof isOld !== 'function' || typeof rm !== 'function') return 0;
    const now = Date.now(); let n = 0;
    const all = snap.val() || {};
    for (const id of Object.keys(all)) {
      const r = all[id];
      if (r && r.status === 'live') continue;      // _endAbandonedRooms handles these
      if (isOld(r, now) && await rm(db, id)) n++;
    }
    if (n) _log('[CLEANUP] removed ' + n + ' of your old rooms');
    return n;
  } catch (e) { _log('[CLEANUP] own rooms skipped: ' + (e && e.message)); return 0; }
}

/* ── [GUESTBOX-001] Guest boxes for viewers (P2P) ───────────────────────────
   The host forwards each guest through one of four slots on the viewer's
   connection; liveRooms/{roomId}/guests says who is in which slot. Viewers
   (and guests on stage, who are viewers too) draw a box per guest, and go
   back to the single host video when the last guest leaves. */
const _vg = { roomId: null, myUid: null, slots: {}, streams: [null, null, null, null], slotMids: null, boxMode: false, lk: {} };

function _vgStart(roomId, db, myUid) {
  _vg.roomId = roomId; _vg.myUid = myUid || null; _vg.slots = {};
  _vg.streams = [null, null, null, null]; _vg.slotMids = null; _vg.boxMode = false; _vg.lk = {};
  if (!db || !roomId) return;
  const gRef = ref(db, 'liveRooms/' + roomId + '/guests');
  const unsub = onValue(gRef, snap => {
    if (_vg.roomId !== roomId) return;
    _vg.slots = snap.val() || {};
    _vgRender();
  }, err => console.warn('[SNX-GUESTBOX] guest list unavailable:', err && err.message));
  if (Array.isArray(_S.viewUnsubs)) _S.viewUnsubs.push(() => { try { unsub(); } catch (_) {} if (_vg.roomId === roomId) _vg.roomId = null; });
}

// Route a slot track to its guest stream. Returns true when handled.
function _vgRouteTrack(event) {
  const mid = event && event.transceiver ? event.transceiver.mid : null;
  if (!_vg.slotMids || mid == null || _vg.slotMids[mid] === undefined) return false;
  const slot = _vg.slotMids[mid];
  const ms = _vg.streams[slot] || (_vg.streams[slot] = new MediaStream());
  if (!ms.getTracks().includes(event.track)) ms.addTrack(event.track);
  event.track.addEventListener('unmute', () => _vgRender());
  event.track.addEventListener('mute',   () => _vgRender());
  _vgRender();
  return true;
}

// Host-only tracks of the viewer connection (excludes guest slots).
function _vgHostTracks(pc) {
  if (!pc || !pc.getTransceivers) return [];
  return pc.getTransceivers()
    .filter(t => !(_vg.slotMids && t.mid != null && _vg.slotMids[t.mid] !== undefined))
    .map(t => t.receiver && t.receiver.track)
    .filter(t => t && t.readyState !== 'ended');
}

function _vgRender() {
  if (!_vg.roomId) return;
  const stage = _getStage();
  if (!stage || stage.classList.contains('is-host')) return;
  const onGuestStage = _guestStageActive;

  const entries = [];
  for (let i = 0; i < MAX_GUEST_BOXES; i++) {
    const g = _vg.slots[i] || _vg.slots[String(i)];
    if (g && g.uid && g.uid !== _vg.myUid) entries.push({ slot: i, g });
  }
  const want = new Set(entries.map(e => e.g.uid));

  // Remove boxes of guests who left
  [..._boxState.values()].forEach(b => { if (b.role === 'guest' && !want.has(b.uid)) window.snxBoxManager.removeGuest(b.uid); });

  if (!entries.length) {
    if (!onGuestStage && _vg.boxMode) _vgCollapseToSolo();
    return;
  }
  if (!onGuestStage && !_vg.boxMode) _vgEnterBoxMode();

  entries.forEach(({ slot, g }) => {
    if (!_boxState.has(g.uid)) window.snxBoxManager.addGuest(g.uid, g.name || 'Guest', g.avatar || '');
    const box = _boxState.get(g.uid);
    if (!box) return;
    const ms = _vg.streams[slot] || _vg.lk[g.uid] || null;   // P2P slot, or LiveKit (LIVEKIT-001)
    const v = ms && ms.getVideoTracks().find(t => t.readyState !== 'ended');
    const flowing = v && !v.muted && v.readyState === 'live';
    if (g.state === 'reconnecting') {
      _setBxState(g.uid, 'reconnecting');
    } else if (flowing || (ms && g.cam === false && g.state === 'live')) {
      if (box.videoEl.srcObject !== ms) window.snxBoxManager.setGuestStream(g.uid, ms);
      else if (box.state !== 'ready') _setBxState(g.uid, 'ready');
    } else {
      _setBxState(g.uid, 'connecting');
    }
    _setBoxMedia(g.uid, g.mic, g.cam);
  });
  if (onGuestStage) _recalcGuestLayout(); else _recalcLayout();
}

// Single host video → box grid (host box + guest boxes).
function _vgEnterBoxMode() {
  const solo = _el('snxLiveViewerVideo');
  const hostStream = (solo && solo.srcObject) || (_S.viewPc ? new MediaStream(_vgHostTracks(_S.viewPc)) : null);
  _boxState.forEach(b => { if (b.el && b.el.parentNode) b.el.parentNode.removeChild(b.el); });
  _boxState.clear();
  _ensureBoxGrid();
  const hnEl = document.querySelector('.snx-live-stage:not(.is-host) .snx-live-host-name');
  const hostBox = _buildBox('_host_', (hnEl && hnEl.textContent.trim()) || '', 'host');
  const grid = document.querySelector('.snx-live-stage:not(.is-host) .snx-live-boxes') || document.querySelector('.snx-live-boxes');
  if (grid) grid.appendChild(hostBox.el);
  _boxState.set('_host_', hostBox);
  if (hostStream) {
    hostBox.videoEl.srcObject = hostStream;
    hostBox.videoEl.muted = false;
    hostBox.videoEl.play().catch(() => {});
    _setBxState('_host_', 'ready');
  }
  if (solo) { solo.style.display = 'none'; try { solo.pause(); } catch (_) {} }   // no double host audio
  _vg.boxMode = true;
}

// Box grid → single host video (last guest left).
function _vgCollapseToSolo() {
  const hostBox = _boxState.get('_host_');
  const hostStream = hostBox ? hostBox.videoEl.srcObject : null;
  _boxState.forEach(b => { if (b.el && b.el.parentNode) b.el.parentNode.removeChild(b.el); });
  _boxState.clear();
  const solo = _el('snxLiveViewerVideo');
  if (solo) {
    if (hostStream && !solo.srcObject) solo.srcObject = hostStream;
    solo.style.display = '';
    solo.play().catch(() => {});
  }
  const stage = _getStage();
  if (stage) { delete stage.dataset.boxes; delete stage.dataset.layout; }
  _vg.boxMode = false;
}

/* ══════════════════════════════════════════════════════════
   MODULE STATE
════════════════════════════════════════════════════════════ */
const _S = {
  /* host */
  hostRoomId:     null,
  hostSessionId:  null,
  hostStream:     null,
  hostCamOn:      true,
  hostMicOn:      true,
  hostPeers:      {},
  hostSigRef:     null,
  hostHbTimer:    null,
  hostCountTimer: null,
  hostStartedAt:  null,
  hostEnded:      false,
  hostReqUnsub:    null,   // RTDB guestRequests listener unsub (host side)
  hostShownReqs:   null,   // Set of viewer UIDs whose card has been shown
  hostSpeakerTimer: null,  // active-speaker polling timer (host stage)
  hostSfuToken:    null,   // LiveKit JWT for the host (null when SFU unavailable)
  hostSfuUrl:      null,   // LiveKit WSS URL for the host session
  /* viewer */
  viewRoomId:    null,
  viewSessId:    null,
  viewPc:        null,
  viewPresRef:   null,
  viewUnsubs:    [],
  viewConnTimeout: null,  // 30-second connection watchdog
  viewReqUnsub:  null,    // Firestore boxRequest status listener unsub (viewer side)
  viewSfuToken:  null,    // LiveKit JWT when viewer is connected via SFU
  /* guest stage */
  _guestStageOpen: false, // true while guest is active in the multi-box stage
  /* hub */
  hubRef:        null,
  hubCb:         null,
};

/* ══════════════════════════════════════════════════════════
   SFU HELPERS
   Wrapper utilities for the snxSfu media layer.
   All calls are no-ops if snxSfu is not loaded (P2P fallback).
════════════════════════════════════════════════════════════ */

/**
 * True when snx-sfu.js has been loaded and the SNX media server provider is ready.
 * When false, live.js falls back to the P2P mesh — which has known limitations:
 *   - guests CANNOT see other guests
 *   - viewers CANNOT see guests
 *   - host creates one RTCPeerConnection per viewer (does not scale)
 * Never claim multi-guest distribution is working when SFU is unavailable.
 */
function _sfuAvailable() {
  return typeof window.snxSfu === 'object' && window.snxSfu !== null;
}

/* ── [REPLAY-001] Live replays ─────────────────────────────────────────────
   "Save replay" on the Go Live screen (shown only when the worker says
   replays are set up). LiveKit records the room into R2; after the live the
   host gets a preview with "Post replay" (a normal video post) or "Skip"
   (deletes the recording). Recording needs the LiveKit connection. */
const _REPLAY_POLL_MS = 3000;
const _REPLAY_WAIT_MS = 6 * 60 * 1000;
let _replayAvail = null;   // cached worker answer

async function _replayAvailable() {
  if (_replayAvail !== null) return _replayAvail;
  try {
    const r = await fetch(_WORKER_BASE + '/snx-live/status', { cache: 'no-store' });
    const j = await r.json();
    _replayAvail = !!(r.ok && j && j.provider === 'livekit' && j.replay);
  } catch (_) { _replayAvail = false; }
  return _replayAvail;
}

async function _replayApi(method, path, body, timeoutMs) {
  const auth = window._snxAuth;
  if (!auth || !auth.currentUser) throw new Error('Not signed in');
  const idToken = await auth.currentUser.getIdToken();
  const ctl = typeof AbortController === 'function' ? new AbortController() : null;
  const tmo = ctl && timeoutMs ? setTimeout(() => ctl.abort(), timeoutMs) : null;
  try {
    const r = await fetch(_WORKER_BASE + path, {
      method,
      headers: Object.assign({ 'Authorization': 'Bearer ' + idToken }, body ? { 'Content-Type': 'application/json' } : {}),
      body: body ? JSON.stringify(body) : undefined,
      signal: ctl ? ctl.signal : undefined,
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { const e = new Error(j.error || ('failed (' + r.status + ')')); e.status = r.status; throw e; }
    return j;
  } finally { if (tmo) clearTimeout(tmo); }
}

// Go Live screen: show the switch when replays are available.
async function _replaySetupOption() {
  const opt = _el('snxLiveReplayOpt'), box = _el('snxLiveReplayToggle');
  if (!opt || !box) return;
  let on = false;
  try { on = localStorage.getItem('snxReplayOn') === '1'; } catch (_) {}
  box.checked = on;
  box.addEventListener('change', () => { try { localStorage.setItem('snxReplayOn', box.checked ? '1' : '0'); } catch (_) {} });
  if (await _replayAvailable()) opt.style.display = '';
}

function _replayBadge(show) {
  const stage = _getStage();
  if (!stage) return;
  let b = stage.querySelector('.snx-live-rec');
  if (show && !b) {
    b = document.createElement('div');
    b.className = 'snx-live-rec';
    b.textContent = '● REC';
    b.title = 'This live is being saved as a replay';
    stage.appendChild(b);
  } else if (!show && b) b.remove();
}

async function _hostReplayStart(roomId) {
  if (!_S.hostReplayWanted || _S.hostRec || _S.hostRoomId !== roomId || _S.hostEnded) return;
  try {
    await _replayApi('POST', '/snx-live/record/start', { roomName: roomId }, 10000);
    if (_S.hostRoomId !== roomId || _S.hostEnded) { _hostReplayStop(roomId); return; }   // ended meanwhile
    _S.hostRec = { roomId };
    _replayBadge(true);
    _log('[REPLAY] recording started');
  } catch (e) {
    console.warn('[REPLAY] could not start recording:', e && e.message);
    if (typeof toastNotification === 'function') toastNotification('📼 The replay could not be started — this live is not being saved.');
  }
}

async function _hostReplayStop(roomId) {
  _replayBadge(false);
  try { await _replayApi('POST', '/snx-live/record/stop', { roomName: roomId }, 6000); }
  catch (e) { console.warn('[REPLAY] stop:', e && e.message); }
}

// End screen: wait for the replay, then let the host post or skip it.
function _replayEndPanel(roomId, title) {
  const ended = document.querySelector('.snx-live-ended');
  if (!ended) return;
  const back = _el('snxLiveEndedBack');
  const p = document.createElement('div');
  p.className = 'snx-replay-panel';
  p.id = 'snxReplayPanel';
  p.innerHTML = '<div class="snx-replay-msg" id="snxReplayMsg">📼 Saving your replay…</div>';
  ended.insertBefore(p, back || null);
  const msg = () => _el('snxReplayMsg');
  const t0 = Date.now();
  let stopped = false;
  const tick = async () => {
    if (stopped || !document.body.contains(p)) return;
    let st = null;
    try { st = await _replayApi('GET', '/snx-live/replay?room=' + encodeURIComponent(roomId), null, 8000); } catch (_) {}
    if (!document.body.contains(p)) return;
    if (st && st.state === 'ready' && st.url) { stopped = true; return _replayShowReady(p, roomId, title, st); }
    if ((st && st.state === 'failed') || Date.now() - t0 > _REPLAY_WAIT_MS) {
      stopped = true;
      const m = msg(); if (m) m.textContent = '📼 The replay could not be saved.';
      return;
    }
    setTimeout(tick, _REPLAY_POLL_MS);
  };
  setTimeout(tick, 1500);
}

function _replayShowReady(p, roomId, title, st) {
  const mins = st.duration ? Math.max(1, Math.round(st.duration / 60)) + ' min' : '';
  p.innerHTML =
    '<div class="snx-replay-msg">📼 Your replay is ready' + (mins ? ' (' + mins + ')' : '') + '</div>' +
    '<video class="snx-replay-video" controls playsinline preload="metadata"></video>' +
    '<input class="snx-replay-caption" id="snxReplayCaption" type="text" maxlength="280" placeholder="Say something about it (optional)…">' +
    '<div class="snx-replay-btns">' +
      '<button class="snx-replay-post" id="snxReplayPost">📤 Post replay</button>' +
      '<button class="snx-replay-skip" id="snxReplaySkip">Skip</button>' +
    '</div>';
  p.querySelector('video').src = st.url;
  const postBtn = _el('snxReplayPost'), skipBtn = _el('snxReplaySkip');
  const done = (text) => { p.innerHTML = '<div class="snx-replay-msg">' + text + '</div>'; };
  postBtn.addEventListener('click', async () => {
    postBtn.disabled = true; skipBtn.disabled = true; postBtn.textContent = 'Posting…';
    try {
      const cap = (_el('snxReplayCaption') || {}).value || '';
      await _replayPost(st.url, cap.trim() || ('📼 Live replay' + (title ? ': ' + title : '')));
      done('✅ Replay posted to the feed.');
      if (typeof toastNotification === 'function') toastNotification('✅ Replay posted');
    } catch (e) {
      console.warn('[REPLAY] post failed:', e && e.message);
      postBtn.disabled = false; skipBtn.disabled = false; postBtn.textContent = '📤 Post replay';
      if (typeof toastNotification === 'function') toastNotification('⚠️ Could not post the replay — try again.');
    }
  });
  skipBtn.addEventListener('click', async () => {
    postBtn.disabled = true; skipBtn.disabled = true;
    try { await _replayApi('POST', '/snx-live/replay/discard', { roomName: roomId }, 8000); done('🗑 Replay deleted.'); }
    catch (_) { postBtn.disabled = false; skipBtn.disabled = false; if (typeof toastNotification === 'function') toastNotification('⚠️ Could not delete the replay — try again.'); }
  });
}

// A normal video post (same fields as the post composer).
async function _replayPost(url, text) {
  const fs = window._snxFirestore;
  const user = _user();
  if (!fs || !fs.addDoc || !fs.collection || !fs.db || !user) throw new Error('Not ready');
  const ud = _userData();
  const now = Date.now();
  const ref = await fs.addDoc(fs.collection(fs.db, 'posts'), {
    postId:       '',
    uid:          user.uid,
    authorName:   ud.displayName || user.displayName || '',
    authorHandle: ud.username || '',
    authorAvatar: ud.avatar || '',
    authorBadges: ud.badges || [],
    authorRole:   ud.role || 'member',
    authorMoodType:  (ud.profileCustom && ud.profileCustom.moodType)  || ud.moodType  || '',
    authorMoodValue: (ud.profileCustom && ud.profileCustom.moodValue) || ud.moodValue || '',
    text:         String(text).slice(0, 280),
    taggedUsers:  [],
    mediaUrl:     url,
    mediaUrls:    [url],
    imageURL:     url,
    mediaType:    'video',
    fileName:     'Live replay.mp4',
    isLiveReplay: true,
    timestamp:    now,
    createdAt:    now,
    expiresAt:    now + 48 * 60 * 60 * 1000,   // same as other feed posts
    visibility:   'public',
    likes:        0,
    likedBy:      [],
    comments:     [],
    repostCount:  0,
    savedToWall:  true,                       // stays on the host's profile wall
    savedToAlbum: false,
  });
  if (fs.updateDoc && fs.doc) { try { await fs.updateDoc(ref, { postId: ref.id }); } catch (_) {} }
  return ref.id;
}

/* ── [LIVEKIT-001] LiveKit media ───────────────────────────────────────────
   Host, accepted guests and viewers send and receive video through LiveKit
   when the worker hands out LiveKit passes. Firebase still holds the room,
   the guest slots (liveRooms/{room}/guests), requests, the viewer list, chat
   and likes. Anyone whose LiveKit connection can't be made falls back to the
   direct (P2P) connection with the host, which stays on for them. */
const _LK_HOST_WAIT_MS   = 10000;   // viewer / guest: host video must arrive by then, else P2P
const _LK_GUEST_JOIN_MS  = 45000;   // host: a guest must join (LiveKit or P2P) by then
const _LK_HOST_RETRIES   = 5;
let   _hostLkRetries     = 0;

function _sfuOnLiveKit() {
  return !!(window.snxSfu && window.snxSfu.providerType === 'livekit');
}

// Viewer / guest stage: a guest's LiveKit stream feeds the normal guest boxes.
function _vgLkSet(uid, stream) {
  if (!uid || !stream) return;
  _vg.lk[uid] = stream;
  stream.getTracks().forEach(t => {
    if (t._snxVg) return;
    t._snxVg = true;
    t.addEventListener('unmute', () => _vgRender());
    t.addEventListener('mute',   () => _vgRender());
    t.addEventListener('ended',  () => _vgRender());
  });
  _vgRender();
}
function _vgLkDrop(uid) {
  if (!_vg.lk[uid]) return;
  delete _vg.lk[uid];
  _vgRender();
}

function _buildHostSfuCallbacks(hostUid, roomId) {
  const lkPeer = uid => { const p = _guestPeers.get(uid); return p && p.lk ? p : null; };
  return {
    onConnected(uid) {
      _log('[SFU] host connected to room as: ' + uid);
    },
    onDisconnected() {
      _log('[SFU] host disconnected from room');
      _hostLkLost(hostUid, roomId);
    },
    onConnectionStateChange(state) {
      _log('[SFU] connection state: ' + state);
    },
    onParticipantJoined(uid) {
      if (uid === hostUid || _hostSlotOf(uid) < 0) return;   // only accepted guests
      const peer = lkPeer(uid);
      if (!peer) return;
      _log('[SFU] guest joined on LiveKit: ' + uid);
      peer.lkSeen = true;
      if (peer.connectTimer) { clearTimeout(peer.connectTimer); peer.connectTimer = null; }
      if (peer.graceTimer)   { clearTimeout(peer.graceTimer);   peer.graceTimer = null; }
      if (!_boxState.has(uid)) window.snxBoxManager.addGuest(uid, peer.name || 'Guest', peer.avatar || '');
    },
    onParticipantLeft(uid) {
      const peer = lkPeer(uid);
      if (!peer || peer.graceTimer) return;
      // LiveKit already tried to reconnect them; keep the slot a little longer.
      _log('[SFU] guest left LiveKit: ' + uid);
      window.snxBoxManager.setGuestState(uid, 'reconnecting');
      _hostSetGuestSlotState(uid, 'reconnecting');
      peer.graceTimer = setTimeout(() => {
        peer.graceTimer = null;
        if (_guestPeers.get(uid) === peer) {
          window.snxBoxManager.setGuestState(uid, 'disconnected');
          _hostCleanupGuest(uid, roomId, _db(), 'removed');
        }
      }, _GUEST_RECONNECT_GRACE_MS);
    },
    onTrackSubscribed(uid, stream) {
      const peer = lkPeer(uid);
      const slot = _hostSlotOf(uid);
      if (!peer || slot < 0) return;
      _log('[SFU] guest video: ' + uid + ' tracks=' + stream.getTracks().length);
      peer.lkSeen = true;
      if (peer.connectTimer) { clearTimeout(peer.connectTimer); peer.connectTimer = null; }
      if (peer.graceTimer)   { clearTimeout(peer.graceTimer);   peer.graceTimer = null; }
      _hostSlots[slot].stream = stream;
      _hostForwardSlot(slot);              // viewers on the direct connection see them too
      if (!_boxState.has(uid)) window.snxBoxManager.addGuest(uid, peer.name || 'Guest', peer.avatar || '');
      window.snxBoxManager.setGuestStream(uid, stream);
      _setBoxMedia(uid, _hostSlots[slot].mic, _hostSlots[slot].cam);
      _hostSetGuestSlotState(uid, 'live');
    },
    onTrackUnsubscribed() {},
    onTrackMuteChanged(uid, kind, muted) {
      if (kind !== 'video') return;
      const box = _boxState.get(uid);
      const co = box && box.el.querySelector('.snx-box-cam-off');
      if (co) co.classList.toggle('show', muted);
    },
    onActiveSpeakersChanged(uids) {
      _boxState.forEach((box, bUid) => {
        box.el.classList.toggle('snx-box-speaking', uids.includes(bUid === '_host_' ? hostUid : bUid));
      });
    },
    onError(err) {
      console.error('[SFU] error:', err);
    },
  };
}

// Host: connect to LiveKit and send the camera. Throws on failure.
async function _hostLkConnect(hostUid, roomId, stream) {
  const { token, url: sfuUrl } = await window.snxSfu.fetchToken(roomId, hostUid, /* canPublish */ true);
  await window.snxSfu.connect({
    sfuUrl, token, roomName: roomId, uid: hostUid, role: 'host',
    callbacks: _buildHostSfuCallbacks(hostUid, roomId),
  });
  if (_S.hostRoomId !== roomId || _S.hostEnded) {     // live ended meanwhile
    try { window.snxSfu.disconnect(); } catch (_) {}
    throw new Error('live ended');
  }
  await window.snxSfu.publishLocalStream(stream);
  window.snxSfu.setCamMuted(!_S.hostCamOn);
  window.snxSfu.setMicMuted(!_S.hostMicOn);
  _S.hostSfuToken = token;
  _S.hostSfuUrl   = sfuUrl;
}

// Host: the LiveKit connection dropped for good (LiveKit's own reconnect
// gave up). Try again a few times; viewers on LiveKit switch to the direct
// connection meanwhile if the host's video stops for too long.
async function _hostLkLost(hostUid, roomId) {
  if (_S.hostRoomId !== roomId || _S.hostEnded || !_S.hostStream) return;
  if (_hostLkRetries >= _LK_HOST_RETRIES) {
    console.warn('[SFU] host: LiveKit unavailable — new guests use the direct connection');
    _S.hostSfuToken = null; _S.hostSfuUrl = null;
    return;
  }
  _hostLkRetries++;
  await new Promise(r => setTimeout(r, 2000 * _hostLkRetries));
  if (_S.hostRoomId !== roomId || _S.hostEnded || !_S.hostStream) return;
  try {
    await _hostLkConnect(hostUid, roomId, _S.hostStream);
    _hostLkRetries = 0;
    _log('[SFU] host reconnected to LiveKit');
  } catch (e) {
    console.warn('[SFU] host LiveKit reconnect failed:', e && e.message);
    try { window.snxSfu.disconnect(); } catch (_) {}
    _hostLkLost(hostUid, roomId);
  }
}

/**
 * Host: a guest accepted while the host is on LiveKit. The guest sends their
 * camera to LiveKit; guestSignaling/{room}/{guest} still carries leave,
 * mic/camera state and the host's removed/ended signal. If the guest can't
 * use LiveKit they write { p2p } there and get the direct connection.
 */
async function _hostStartGuestLk(guestUid, req, roomId, db) {
  const prev = _guestPeers.get(guestUid);
  if (prev) _hostClosePeerOnly(prev);
  const sigRef = ref(db, 'guestSignaling/' + roomId + '/' + guestUid);
  const peer = {
    pc: null, lk: true, lkSeen: false, sigUnsub: null, connectTimer: null, graceTimer: null,
    name: req.name, avatar: req.avatar, rejoins: 0, answered: false,
  };
  _guestPeers.set(guestUid, peer);
  const current = () => _guestPeers.get(guestUid) === peer;

  peer.connectTimer = setTimeout(() => {
    peer.connectTimer = null;
    if (current() && !peer.lkSeen) {
      console.warn('[SNX-GUESTBOX] guest never joined — releasing:', guestUid);
      window.snxBoxManager.setGuestState(guestUid, 'failed');
      _hostCleanupGuest(guestUid, roomId, db, 'failed');
    }
  }, _LK_GUEST_JOIN_MS);

  // Start from a clean branch (an old "left" must not end the new session).
  try { await set(sigRef, { lk: true, at: Date.now() }); } catch (e) {
    console.warn('[SNX-GUESTBOX] could not reset guest signaling:', e && e.message);
  }
  if (!current()) return;
  let seenBranch = false;
  peer.sigUnsub = onValue(sigRef, snap => {
    if (!current()) return;
    if (!snap.exists()) {
      if (seenBranch) { console.log('[SNX-GUESTBOX] guest left (branch removed):', guestUid); _hostCleanupGuest(guestUid, roomId, db, null); }
      return;
    }
    seenBranch = true;
    const d = snap.val() || {};
    if (d.left) {
      console.log('[SNX-GUESTBOX] guest left the stage:', guestUid);
      _hostCleanupGuest(guestUid, roomId, db, null);
      return;
    }
    if (d.media && typeof d.media === 'object') _hostSetGuestMedia(guestUid, d.media.mic, d.media.cam);
    if (d.p2p && !peer.lkSeen) {
      console.log('[SNX-GUESTBOX] guest can\'t use LiveKit — direct connection:', guestUid);
      _hostStartGuestPeer(guestUid, req, roomId, db);
    }
  }, err => console.warn('[SNX-GUESTBOX] guest signaling listener failed:', guestUid, err && err.message));
}

/**
 * Viewer: LiveKit callbacks. The host's video goes to the single viewer
 * video (or the host box while guests are on); guests go into the normal
 * guest boxes, which liveRooms/{room}/guests drives (_vgRender).
 * onHostVideo is called the first time the host's video arrives.
 */
function _buildViewerSfuCallbacks(roomId, hostUid, onHostVideo, onLost) {
  function _attachHost(stream) {
    if (_vg.boxMode && _boxState.has('_host_')) {
      const hb = _boxState.get('_host_');
      if (hb.videoEl.srcObject !== stream) {
        hb.videoEl.srcObject = stream;
        hb.videoEl.muted = false;
        hb.videoEl.play().catch(() => {});
      }
      _setBxState('_host_', 'ready');
      return;
    }
    const video = _el('snxLiveViewerVideo');
    if (!video) return;
    if (video.srcObject !== stream) video.srcObject = stream;
    const p = video.play();
    if (p) p.then(() => { _clearViewerTimeout(); _setViewerStatus('playing'); })
            .catch(() => _setViewerStatus('tap-to-play'));
  }
  return {
    onConnected(uid) {
      _log('[SFU] viewer connected: ' + uid);
      _setViewerStatus('connected');
    },
    onDisconnected() {
      _log('[SFU] viewer disconnected');
      if (onLost) onLost('disconnected');
    },
    onConnectionStateChange(state) {
      _log('[SFU] viewer connection state: ' + state);
      if (state === 'reconnecting') _setViewerStatus('connecting');
    },
    onParticipantJoined() {},
    onParticipantLeft(uid) {
      if (uid === hostUid) { if (onLost) onLost('host-left'); return; }
      _vgLkDrop(uid);
    },
    onTrackSubscribed(uid, stream) {
      if (_S.viewRoomId !== roomId) return;
      if (uid === hostUid) {
        _attachHost(stream);
        if (onHostVideo) onHostVideo();
      } else {
        _vgLkSet(uid, stream);
      }
    },
    onTrackUnsubscribed() {},
    onTrackMuteChanged() { _vgRender(); },
    onActiveSpeakersChanged(uids) {
      _boxState.forEach((box, bUid) => {
        box.el.classList.toggle('snx-box-speaking', uids.includes(bUid === '_host_' ? hostUid : bUid));
      });
    },
    onError(err) {
      console.error('[SFU] viewer error:', err);
    },
  };
}

/**
 * Guest on stage: LiveKit callbacks. The host goes to the host box, other
 * guests to their boxes (_vgRender). onHostVideo: first host video.
 */
function _buildGuestSfuCallbacks(roomId, hostUid, onHostVideo) {
  return {
    onConnected(uid) {
      _log('[SFU] guest connected as: ' + uid);
    },
    onDisconnected() {
      _log('[SFU] guest SFU disconnected');
      if (_guestStageActive && !_guestLeaving) {
        if (typeof toastNotification === 'function') toastNotification('📡 Connection to the stage was lost.');
        _guestLeaveStage(false);
      }
    },
    onConnectionStateChange(state) {
      _log('[SFU] guest connection state: ' + state);
      const hostBox = _boxState.get('_host_');
      if (hostBox && state === 'reconnecting') _setBxState('_host_', 'reconnecting');
      if (hostBox && state === 'connected' && hostBox.videoEl.srcObject) _setBxState('_host_', 'ready');
    },
    onParticipantJoined() {},
    onParticipantLeft(uid) {
      if (uid !== hostUid) _vgLkDrop(uid);
    },
    onTrackSubscribed(uid, stream) {
      if (uid !== hostUid) { _vgLkSet(uid, stream); return; }
      _guestStageHostStream = stream;
      const hostBox = _boxState.get('_host_');
      if (hostBox) {
        if (hostBox.videoEl.srcObject !== stream) {
          hostBox.videoEl.srcObject = stream;
          hostBox.videoEl.muted = false;
          hostBox.videoEl.play().catch(() => {});
        }
        _setBxState('_host_', 'ready');
      }
      if (onHostVideo) onHostVideo();
    },
    onTrackUnsubscribed() {},
    onTrackMuteChanged() { _vgRender(); },
    onActiveSpeakersChanged(uids) {
      _boxState.forEach((box, bUid) => {
        const u = bUid === '_host_' ? hostUid : (bUid === '_you_' ? _guestViewerUid : bUid);
        box.el.classList.toggle('snx-box-speaking', uids.includes(u));
      });
    },
    onError(err) {
      console.error('[SFU] guest error:', err);
    },
  };
}




/* ══════════════════════════════════════════════════════════
   PUBLIC API
════════════════════════════════════════════════════════════ */

window.goLiveOrWatch = function() { window.snxLiveOpenGoLive(); };

window.snxLiveOpenGoLive = function() {
  _log('[LIVE] GO LIVE clicked');
  const user = _user();
  if (!user) {
    _log('[LIVE] GO LIVE — no auth user, aborting');
    if (typeof toastNotification === 'function') toastNotification('⛔ Log in to go live.');
    return;
  }
  _log('[LIVE] GO LIVE — auth OK, opening setup screen');
  _openSetupScreen();
};

window.snxLiveOpenViewer = function(roomId) {
  if (!roomId) return;
  const user = _user();
  if (!user) {
    if (typeof toastNotification === 'function') toastNotification('⛔ Log in to watch live.');
    return;
  }
  _openViewerScreen(roomId);
};

window.snxLivePageOpen = function() {
  console.log('[LIVE] 7 snxLivePageOpen called');
  _log('[LIVE] init started — snxLivePageOpen');
  _log('[LIVE] auth ready — user=' + (_user() ? _user().uid.slice(0,8) + '…' : 'null'));
  _log('[LIVE] db ready — _db()=' + (!!_db()));
  _renderHub();
};

/* ══════════════════════════════════════════════════════════
   OVERLAY
════════════════════════════════════════════════════════════ */
function _getOverlay() {
  let ov = _el('snxLiveOverlay');
  if (!ov) {
    ov = document.createElement('div');
    ov.id = 'snxLiveOverlay';
    document.body.appendChild(ov);
  }
  return ov;
}
function _showOverlay(html) {
  const ov = _getOverlay();
  ov.innerHTML = html;
  ov.classList.add('is-open');
  return ov;
}
function _closeOverlay() {
  const ov = _el('snxLiveOverlay');
  if (ov) { ov.classList.remove('is-open'); ov.innerHTML = ''; }
}

/* ══════════════════════════════════════════════════════════
   STAGE 1 — SETUP / GO LIVE SCREEN
════════════════════════════════════════════════════════════ */
function _openSetupScreen() {
  _log('[LIVE] host startup entered');
  _log('[LIVE] requesting media');
  _showOverlay(_buildSetupHTML());

  const previewVideo = _el('snxLivePreviewVideo');
  const previewOff   = _el('snxLivePreviewOff');
  const camBtn       = _el('snxLiveCamBtn');
  const micBtn       = _el('snxLiveMicBtn');
  const flipBtn      = _el('snxLiveFlipBtn');
  const startBtn     = _el('snxLiveStartBtn');
  const titleInput   = _el('snxLiveTitleInput');
  const errEl        = _el('snxLiveSetupErr');

  let localStream = null;
  let camOn       = true;
  let micOn       = true;
  let facingMode  = 'user';

  function _showErr(msg) { if (errEl) errEl.textContent = msg; }
  function _clearErr()   { if (errEl) errEl.textContent = ''; }

  async function _acquireStream(facing) {
    try {
      return await navigator.mediaDevices.getUserMedia({
        video: { facingMode: facing, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (_) {
      return navigator.mediaDevices.getUserMedia({ video: true, audio: true });
    }
  }

  async function _startPreview(facing) {
    _clearErr();
    if (localStream) localStream.getTracks().forEach(t => t.stop());
    try {
      localStream = await _acquireStream(facing);
      if (previewVideo) { previewVideo.srcObject = localStream; previewVideo.play().catch(() => {}); }
      if (previewOff)   previewOff.classList.remove('show');
      _hLog('media-ready');
    } catch (e) {
      _hErr('media-ready', e, 'getUserMedia', null);
      _showErr(
        e.name === 'NotAllowedError'   ? '⛔ Camera/mic permission denied. Allow access and try again.' :
        e.name === 'NotFoundError'     ? '⛔ No camera or microphone found on this device.' :
        e.name === 'NotReadableError'  ? '⛔ Camera or mic is busy. Close other apps and try again.' :
        '⛔ Could not access camera: ' + e.message
      );
      if (previewOff) previewOff.classList.add('show');
    }
  }

  _startPreview(facingMode);
  _replaySetupOption();   // REPLAY-001

  if (camBtn) camBtn.addEventListener('click', () => {
    camOn = !camOn;
    if (localStream) localStream.getVideoTracks().forEach(t => { t.enabled = camOn; });
    camBtn.classList.toggle('off', !camOn);
    camBtn.textContent = camOn ? '📷' : '🚫';
    if (previewOff) previewOff.classList.toggle('show', !camOn);
    _clearErr();
  });

  if (micBtn) micBtn.addEventListener('click', () => {
    micOn = !micOn;
    if (localStream) localStream.getAudioTracks().forEach(t => { t.enabled = micOn; });
    micBtn.classList.toggle('off', !micOn);
    micBtn.textContent = micOn ? '🎤' : '🔇';
  });

  if (flipBtn) flipBtn.addEventListener('click', async () => {
    facingMode = facingMode === 'user' ? 'environment' : 'user';
    await _startPreview(facingMode);
  });

  const cancelBtn = _el('snxLiveSetupCancel');
  if (cancelBtn) cancelBtn.addEventListener('click', () => {
    if (localStream) localStream.getTracks().forEach(t => t.stop());
    _closeOverlay();
  });

  if (startBtn) startBtn.addEventListener('click', async () => {
    if (!localStream) { _showErr('⛔ No camera stream. Allow camera access first.'); return; }
    const user = _user();
    if (!user) { _showErr('⛔ Not authenticated.'); return; }

    startBtn.disabled = true;
    startBtn.textContent = 'GOING LIVE…';
    _clearErr();
    const _rt = _el('snxLiveReplayToggle'), _ro = _el('snxLiveReplayOpt');
    _S.hostReplayWanted = !!(_rt && _rt.checked && _ro && _ro.style.display !== 'none');   // REPLAY-001
    _S.hostRec = null;
    _S.hostTitle = titleInput ? titleInput.value.trim() : '';

    try {
      await _startLive(user, localStream, titleInput ? titleInput.value.trim() : '', facingMode, camOn, micOn);
    } catch (e) {
      _hErr('startLive', e, null, null);
      _showErr('⛔ Failed to start live: ' + e.message);
      startBtn.disabled = false;
      startBtn.textContent = 'START LIVE';
    }
  });
}

function _buildSetupHTML() {
  return `
<div class="snx-live-setup">
  <div class="snx-live-setup-header">
    <span class="snx-live-setup-title">🔴 GO LIVE</span>
    <button class="snx-live-setup-cancel" id="snxLiveSetupCancel">✕ Cancel</button>
  </div>
  <div class="snx-live-preview-wrap">
    <video id="snxLivePreviewVideo" playsinline muted autoplay></video>
    <div class="snx-live-preview-off" id="snxLivePreviewOff">
      <span class="snx-live-preview-off-icon">📷</span>
      <span>Camera off</span>
    </div>
  </div>
  <div class="snx-live-setup-controls">
    <button class="snx-live-ctrl-btn" id="snxLiveCamBtn" title="Toggle Camera">📷</button>
    <button class="snx-live-ctrl-btn" id="snxLiveMicBtn" title="Toggle Mic">🎤</button>
    <button class="snx-live-ctrl-btn" id="snxLiveFlipBtn" title="Flip Camera">🔄</button>
  </div>
  <div class="snx-live-setup-bottom">
    <input id="snxLiveTitleInput" class="snx-live-title-input"
      type="text" maxlength="80" placeholder="Add a title (optional)…" autocomplete="off">
    <label class="snx-live-replay-opt" id="snxLiveReplayOpt" style="display:none">
      <input type="checkbox" id="snxLiveReplayToggle"> 📼 Save replay
    </label>
    <button class="snx-live-start-btn" id="snxLiveStartBtn">START LIVE</button>
    <div class="snx-live-setup-err" id="snxLiveSetupErr"></div>
  </div>
</div>`;
}

/* ══════════════════════════════════════════════════════════
   STAGE 2 — CREATE FIREBASE LIVE ROOM
════════════════════════════════════════════════════════════ */
async function _endAbandonedRooms(userId, db) {
  _log('Checking for abandoned rooms for host: ' + userId);
  try {
    // LIVE-FIX-001: only live rooms are fetched, not every room ever made.
    const snap = await get(_liveRoomsQuery(db));
    if (!snap.exists()) return;
    const all = snap.val() || {};
    const abandoned = Object.values(all).filter(
      r => r && r.hostId === userId && r.status === 'live'
    );
    for (const r of abandoned) {
      _log('Ending abandoned room: ' + r.roomId);
      try {
        await update(ref(db, 'liveRooms/' + r.roomId), {
          status: 'ended',
          endedAt: serverTimestamp(),
          endReason: 'host',
        });
      } catch (_) {}
      try { await remove(ref(db, 'liveSignaling/' + r.roomId)); } catch (_) {}
      try { await remove(ref(db, 'livePresence/'  + r.roomId)); } catch (_) {}
    }
    if (abandoned.length) _log('Cleaned ' + abandoned.length + ' abandoned room(s)');
  } catch (e) {
    _hErr('endAbandoned', e, 'liveRooms', null);
  }
}

async function _startLive(user, localStream, title, facingMode, camOn, micOn) {
  _log('Auth ready — uid=' + user.uid);

  const db = _db();
  if (!db) throw new Error('Firebase RTDB not initialised');

  // Fetch fresh TURN credentials before creating any peer connections.
  // Non-blocking: if it fails we fall back to STUN-only transparently.
  await _fetchTurnConfig();

  await _endAbandonedRooms(user.uid, db);
  _cleanupOwnOldRooms(user.uid, db);   // LIVE-FIX-001 — not awaited, never blocks going live

  const ud         = _userData();
  const sessionId  = _uid();
  const roomId     = user.uid.replace(/[^a-zA-Z0-9_-]/g,'_').slice(0,20) + '_' + Date.now().toString(36);
  const hostName   = ud.displayName || ud.username || user.displayName || user.email || 'Creator';
  const hostAvatar = ud.profileImage || ud.photoURL || user.photoURL || '';
  const startedAt  = Date.now();

  _hLog('roomId', roomId);

  const roomRef = ref(db, 'liveRooms/' + roomId);
  await set(roomRef, {
    roomId,
    sessionId,
    hostId: user.uid,
    hostName,
    hostAvatar,
    title: title || '',
    status: 'live',
    startedAt,
    lastHeartbeat: startedAt,
    viewerCount: 0,
    likeCount: 0,
  });
  _log('Room created: ' + roomId + ' sessionId: ' + sessionId);
  _hLog('room-created', 'roomId=' + roomId);

  // LIVE-RECONNECT-001: if the host's connection drops, the database marks
  // the live ended (reason 'disconnect', at the server's time — it used to
  // record the start time). When the host's phone reconnects, the live is
  // marked live again and the drop handler re-armed; viewers wait 20 s
  // before leaving on a 'disconnect' end, so a short network blip no longer
  // ends the live for everyone.
  _hostWatchConnection(db, roomId);

  _S.hostRoomId     = roomId;
  _S.hostSessionId  = sessionId;
  _S.hostStream     = localStream;
  _S.hostCamOn      = camOn;
  _S.hostMicOn      = micOn;
  _S.hostPeers      = {};
  _S.hostEnded      = false;
  _S.hostStartedAt  = startedAt;
  _S.hostSfuToken   = null;
  _S.hostSfuUrl     = null;

  // ── SFU media path (mediasoup) ────────────────────────────────────────────
  // When snxSfu is loaded, connect to the SNX mediasoup server and publish.
  // On failure, fall through silently to the P2P path.
  if (_sfuAvailable()) {
    _log('[SFU] Host: connecting — provider: ' + window.snxSfu.providerType + ' roomId: ' + roomId);
    console.log('[SNX LIVE] Media provider:', window.snxSfu.providerType);
    // LIVEKIT-001: not awaited — the direct connection below starts at once
    // and serves viewers until (or unless) LiveKit is up.
    (async () => {
      try {
        await window.snxSfu.ensureRoom(roomId);
        _hostLkRetries = 0;
        await _hostLkConnect(user.uid, roomId, localStream);
        _log('[SFU] Host connected and publishing');
        _hostReplayStart(roomId);   // REPLAY-001
      } catch (sfuErr) {
        console.error('[SFU] Host connect failed — falling back to P2P:', sfuErr.message);
        if (_S.hostReplayWanted && _S.hostRoomId === roomId && typeof toastNotification === 'function') {
          toastNotification('📼 Replays need the LiveKit connection — this live is not being saved.');
        }
        if (_S.hostRoomId === roomId) {
          try { window.snxSfu.disconnect(); } catch (_) {}
          _S.hostSfuToken = null;
          _S.hostSfuUrl   = null;
        }
      }
    })();
  }

  // ── P2P path — direct RTCPeerConnection to each viewer ───────────────────
  // Always active: handles viewers who join without SFU,
  // and acts as the sole transport when SFU is unavailable.
  _log('Signaling ready');
  _startHostWebRTC(user, roomId, localStream, db);
  _log('WebRTC ready');

  const hbRef = ref(db, 'liveRooms/' + roomId + '/lastHeartbeat');
  _S.hostHbTimer = setInterval(async () => {
    try { await set(hbRef, Date.now()); } catch (_) {}
  }, HB_INTERVAL_MS);

  _openHostStage(user, roomId, title, hostName, localStream, db, camOn, micOn);
  _log('LIVE STARTED');
}

/* ══════════════════════════════════════════════════════════
   STAGE 3 — HOST WebRTC
════════════════════════════════════════════════════════════ */
function _startHostWebRTC(user, roomId, localStream, db) {
  const sigBase    = 'liveSignaling/' + roomId;
  const viewersRef = ref(db, sigBase);

  const cb = onValue(viewersRef, async (snap) => {
    if (!snap.exists()) return;
    const data = snap.val();
    for (const viewerId of Object.keys(data)) {
      if (_S.hostPeers[viewerId]) continue;
      if (data[viewerId] && data[viewerId].viewerReady) {
        _hLog('viewer-ready', 'viewerId=' + viewerId + ' roomId=' + roomId);
        await _hostConnectViewer(viewerId, roomId, localStream, db);
      }
    }
  }, (err) => {
    // If this fires it means the RTDB rule at liveSignaling/{roomId} does not
    // grant read access to the host. Fix: add ".read": "auth != null" at the
    // $roomId level in database.rules.json (done in SNS-2026-LIVE-005).
    _hErr('viewer-watcher', err, sigBase, roomId);
    console.error('[LIVE-HOST] CRITICAL — cannot watch liveSignaling/' + roomId +
      ' | code=' + (err.code || err.message) +
      ' | Host will not detect viewers. Verify RTDB rules.');
  });

  _S.hostSigRef  = viewersRef;
  _S._hostSigOff = () => off(viewersRef, 'value', cb);
}

async function _hostConnectViewer(viewerId, roomId, localStream, db) {
  const pc = new RTCPeerConnection(_buildIceConfig());
  _S.hostPeers[viewerId] = pc;
  _hLog('peer-created', 'viewerId=' + viewerId + ' roomId=' + roomId);

  localStream.getTracks().forEach(t => pc.addTrack(t, localStream));
  _hLog('tracks-added', 'viewerId=' + viewerId);

  // GUESTBOX-001: four guest slots on every viewer connection, so viewers
  // (and guests on stage) see the guest boxes. Empty slots send nothing.
  _hostAddSlotTransceivers(pc);
  _hostApplyAllSlotsToPc(pc);

  const sigPath = 'liveSignaling/' + roomId + '/' + viewerId;

  // ── ICE candidate publishing: push-keyed children (one key per candidate) ──
  pc.onicecandidate = async ({ candidate }) => {
    if (!candidate) return;
    _hLog('ice-created', 'viewerId=' + viewerId);
    const icePath = sigPath + '/hostCandidates';
    try {
      await set(push(ref(db, icePath)), candidate.toJSON());
      _hLog('ice-created', 'written viewerId=' + viewerId);
    } catch (e) {
      _hErr('ice-created', e, icePath, roomId);
    }
  };

  pc.oniceconnectionstatechange = () => {
    _hLog('connection-state', 'ice=' + pc.iceConnectionState + ' viewerId=' + viewerId);
  };

  pc.onconnectionstatechange = () => {
    _hLog('connection-state', pc.connectionState + ' viewerId=' + viewerId);
    if (pc.connectionState === 'connected') _hostApplyAllSlotsToPc(pc);   // bitrate caps need a negotiated sender
    if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
      _cleanHostPeer(viewerId, db, roomId);
    }
  };

  // ── Create and publish offer ──
  let offer;
  try {
    offer = await pc.createOffer();
    _hLog('offer-created', 'viewerId=' + viewerId);
  } catch (e) {
    _hErr('offer-created', e, sigPath + '/offer', roomId);
    _cleanHostPeer(viewerId, db, roomId);
    return;
  }

  try {
    await pc.setLocalDescription(offer);
  } catch (e) {
    _hErr('offer-written', e, sigPath + '/offer', roomId);
    _cleanHostPeer(viewerId, db, roomId);
    return;
  }

  try {
    // slotMids tells the viewer which tracks belong to which guest slot
    await set(ref(db, sigPath + '/offer'), { type: offer.type, sdp: offer.sdp, slotMids: _hostSlotMids(pc) });
    _hLog('offer-written', 'viewerId=' + viewerId);
  } catch (e) {
    _hErr('offer-written', e, sigPath + '/offer', roomId);
    _cleanHostPeer(viewerId, db, roomId);
    return;
  }

  // ── Watch for viewer answer — apply only once ──
  let answerApplied = false;
  const ansRef = ref(db, sigPath + '/answer');
  const ansCb  = onValue(ansRef, async (s) => {
    if (!s.exists() || answerApplied) return;
    if (pc.signalingState !== 'have-local-offer') return;
    answerApplied = true;
    _hLog('answer-received', 'viewerId=' + viewerId);
    try {
      await pc.setRemoteDescription(new RTCSessionDescription(s.val()));
      _hLog('remote-description-set', 'viewerId=' + viewerId);
      // Flush any viewer ICE that arrived before remoteDescription was ready
      _flushHostPendingViewerCands(viewerId, pc, sigPath, db, roomId);
    } catch (e) {
      _hErr('remote-description-set', e, sigPath + '/answer', roomId);
      answerApplied = false;
    }
  });

  // ── Watch for viewer ICE candidates — push-keyed, Set-tracked, queued until remoteDesc ──
  const appliedViewerCandIds  = new Set();
  const pendingViewerCands    = [];   // queued before remoteDescription is ready
  _S.hostPeers[viewerId + '_pendingViewerCands'] = pendingViewerCands;
  _S.hostPeers[viewerId + '_appliedViewerCandIds'] = appliedViewerCandIds;

  const vcRef = ref(db, sigPath + '/viewerCandidates');
  const vcCb  = onValue(vcRef, async (s) => {
    if (!s.exists()) return;
    const all = s.val();
    for (const [key, cand] of Object.entries(all)) {
      if (appliedViewerCandIds.has(key)) continue;
      if (!pc.remoteDescription) {
        _hLog('ice-received', 'queued viewerCand key=' + key + ' viewerId=' + viewerId);
        pendingViewerCands.push({ key, cand });
        appliedViewerCandIds.add(key);   // prevent double-queuing
      } else {
        _hLog('ice-received', 'applying viewerCand key=' + key + ' viewerId=' + viewerId);
        try {
          await pc.addIceCandidate(new RTCIceCandidate(cand));
          appliedViewerCandIds.add(key);
          _hLog('ice-applied', 'viewerCand key=' + key + ' viewerId=' + viewerId);
        } catch (e) {
          _hErr('ice-applied', e, sigPath + '/viewerCandidates', roomId);
        }
      }
    }
  });

  _S.hostPeers[viewerId + '_cleanup'] = () => {
    try { off(ansRef, 'value', ansCb); } catch (_) {}
    try { off(vcRef,  'value', vcCb);  } catch (_) {}
    try { pc.close(); } catch (_) {}
  };
}

/** Called after host setRemoteDescription to drain queued viewer ICE candidates. */
async function _flushHostPendingViewerCands(viewerId, pc, sigPath, db, roomId) {
  const pending = _S.hostPeers[viewerId + '_pendingViewerCands'] || [];
  if (!pending.length) return;
  _hLog('ice-applied', 'flushing ' + pending.length + ' queued viewerCands for viewerId=' + viewerId);
  const applied = _S.hostPeers[viewerId + '_appliedViewerCandIds'] || new Set();
  for (const { key, cand } of pending.splice(0)) {
    try {
      await pc.addIceCandidate(new RTCIceCandidate(cand));
      applied.add(key);
      _hLog('ice-applied', 'flushed viewerCand key=' + key + ' viewerId=' + viewerId);
    } catch (e) {
      _hErr('ice-applied', e, sigPath + '/viewerCandidates', roomId);
    }
  }
}

function _cleanHostPeer(viewerId, db, roomId) {
  const cleanup = _S.hostPeers[viewerId + '_cleanup'];
  if (cleanup) { try { cleanup(); } catch (_) {} }
  delete _S.hostPeers[viewerId];
  delete _S.hostPeers[viewerId + '_cleanup'];
  delete _S.hostPeers[viewerId + '_pendingViewerCands'];
  delete _S.hostPeers[viewerId + '_appliedViewerCandIds'];
  try { remove(ref(db, 'liveSignaling/' + roomId + '/' + viewerId)); } catch (_) {}
}

/* ══════════════════════════════════════════════════════════
   VIEWER LIST (VIEWER-LIST-001)
   Tap the 👁 count (host or viewer) to see who is watching now. Built from
   livePresence/{room} (one entry per open viewer screen, readable by signed-in
   members) and public profiles in Firestore users/{uid}. The count shows
   people, not open screens: the same person on two devices counts once.
════════════════════════════════════════════════════════════ */
const _VL_MAX_ROWS = 100;
const _vl = { pres: {}, open: false, countId: null, profiles: new Map(), loading: new Set() };

function _vlUids(pres) {
  const seen = new Map();   // uid → earliest joinedAt
  for (const e of Object.values(pres || {})) {
    if (!e || typeof e.uid !== 'string' || !e.uid) continue;
    const at = Number(e.joinedAt) || 0;
    if (!seen.has(e.uid) || at < seen.get(e.uid)) seen.set(e.uid, at);
  }
  return [...seen.entries()].sort((a, b) => a[1] - b[1]).map(x => x[0]);
}

function _vlCount(pres) { return _vlUids(pres).length; }

// Called with every presence update of the open live screen.
function _vlSet(pres, countId) {
  _vl.pres = pres || {};
  if (countId) _vl.countId = countId;
  const el = _vl.countId && _el(_vl.countId);
  if (el) el.textContent = '👁 ' + _vlCount(_vl.pres);
  if (_vl.open) _vlRender();
}

function _vlReset() { _vl.pres = {}; _vl.open = false; _vl.countId = null; }

// Make the count tappable. Safe to call more than once.
function _vlBind(countId) {
  _vl.countId = countId;
  const el = _el(countId);
  if (!el || el.dataset.vlBound) return;
  el.dataset.vlBound = '1';
  el.classList.add('snx-vl-trigger');
  el.setAttribute('role', 'button');
  el.setAttribute('tabindex', '0');
  el.setAttribute('aria-label', 'See who is watching');
  const open = (e) => { e.preventDefault(); e.stopPropagation(); _vlOpen(); };
  el.addEventListener('click', open);
  el.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') open(e); });
}

async function _vlProfile(uid) {
  if (_vl.profiles.has(uid) || _vl.loading.has(uid)) return;
  const fs = window._snxFirestore;
  if (!fs || !fs.getDoc || !fs.doc || !fs.db) return;
  _vl.loading.add(uid);
  try {
    const snap = await fs.getDoc(fs.doc(fs.db, 'users', uid));
    const d = snap && snap.exists() ? (snap.data() || {}) : {};
    _vl.profiles.set(uid, d.deleted ? { name: 'Member', username: '', avatar: '' } : {
      name:     String(d.displayName || d.name || d.username || 'Member').slice(0, 60),
      username: String(d.username || '').slice(0, 40),
      avatar:   String(d.profileImage || d.photoURL || d.avatar || ''),
    });
  } catch (_) {
    _vl.profiles.set(uid, { name: 'Member', username: '', avatar: '' });
  }
  _vl.loading.delete(uid);
  if (_vl.open) _vlRender();
}

function _vlOpen() {
  const stage = _getStage();
  if (!stage) return;
  let sheet = _el('snxViewerListSheet');
  if (!sheet) {
    sheet = document.createElement('div');
    sheet.id = 'snxViewerListSheet';
    sheet.className = 'snx-vl-sheet';
    sheet.setAttribute('role', 'dialog');
    sheet.setAttribute('aria-label', 'Who is watching');
    sheet.innerHTML =
      '<div class="snx-vl-backdrop" data-vl-close="1"></div>' +
      '<div class="snx-vl-panel">' +
        '<div class="snx-vl-head"><span class="snx-vl-title" id="snxViewerListTitle">👁 Watching now</span>' +
        '<button class="snx-vl-close" data-vl-close="1" aria-label="Close">✕</button></div>' +
        '<div class="snx-vl-list" id="snxViewerListRows"></div>' +
      '</div>';
    sheet.addEventListener('click', (e) => {
      e.stopPropagation();
      if (e.target && e.target.dataset && e.target.dataset.vlClose) _vlClose();
    });
    stage.appendChild(sheet);
  }
  _vl.open = true;
  sheet.classList.add('open');
  _vlRender();
}

function _vlClose() {
  _vl.open = false;
  const sheet = _el('snxViewerListSheet');
  if (sheet) sheet.classList.remove('open');
}

function _vlRender() {
  const rows = _el('snxViewerListRows'), title = _el('snxViewerListTitle');
  if (!rows) return;
  const uids = _vlUids(_vl.pres);
  const me = (_user() || {}).uid;
  if (title) title.textContent = '👁 Watching now · ' + uids.length;
  if (!uids.length) {
    rows.innerHTML = '<div class="snx-vl-empty">No one is watching yet.</div>';
    return;
  }
  const shown = uids.slice(0, _VL_MAX_ROWS);
  rows.innerHTML = shown.map(uid => {
    const p = _vl.profiles.get(uid);
    if (!p) _vlProfile(uid);
    const name = p ? p.name : 'Loading…';
    const av = p && p.avatar && /^https:\/\//.test(p.avatar)
      ? '<div class="snx-vl-av" style="background-image:url(' + _esc(p.avatar) + ')"></div>'
      : '<div class="snx-vl-av">' + _esc((p ? p.name : '?').charAt(0).toUpperCase()) + '</div>';
    return '<div class="snx-vl-row" data-uid="' + _esc(uid) + '">' + av +
      '<div class="snx-vl-names"><div class="snx-vl-name">' + _esc(name) +
      (uid === me ? ' <span class="snx-vl-you">you</span>' : '') + '</div>' +
      (p && p.username ? '<div class="snx-vl-user">@' + _esc(p.username) + '</div>' : '') +
      '</div></div>';
  }).join('') + (uids.length > shown.length
    ? '<div class="snx-vl-more">and ' + (uids.length - shown.length) + ' more</div>' : '');
}

// REQ-FIX-001: a box's name tag sits at its bottom-left; on phones the
// bottom box's tag ended up behind the chat bar. Tags that would be covered
// move to the top of their box (unless the top bar covers that spot too).
function _fixBoxLabels() {
  const stage = _getStage();
  if (!stage) return;
  const bar = stage.querySelector('.snx-live-chat-input-row');
  const top = stage.querySelector('.snx-live-top-bar');
  const br = bar && bar.getBoundingClientRect();
  const tr = top && top.getBoundingClientRect();
  const hit = (a, b) => b && b.width && a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
  stage.querySelectorAll('.snx-box').forEach(box => {
    const lab = box.querySelector('.snx-box-label');
    if (!lab) return;
    const bx = box.getBoundingClientRect(), h = lab.offsetHeight || 16, w = lab.offsetWidth || 60;
    const atBottom = { left: bx.left + 7, right: bx.left + 7 + w, top: bx.bottom - 5 - h, bottom: bx.bottom - 5 };
    const atTop    = { left: bx.left + 7, right: bx.left + 7 + w, top: bx.top + 5, bottom: bx.top + 5 + h };
    const wantTop  = !!(bx.width && hit(atBottom, br) && !hit(atTop, tr));
    if (box.classList.contains('snx-label-top') !== wantTop) box.classList.toggle('snx-label-top', wantTop);
  });
}
let _fixLabelsTimer = null;
function _scheduleFixBoxLabels() {
  if (_fixLabelsTimer) return;
  _fixLabelsTimer = setTimeout(() => { _fixLabelsTimer = null; try { _fixBoxLabels(); } catch (_) {} }, 120);
}
if (typeof window !== 'undefined') {
  window.addEventListener('resize', _scheduleFixBoxLabels);
  if (typeof MutationObserver === 'function') {
    new MutationObserver(muts => {
      for (const m of muts) {
        const t = m.target;
        if (m.type === 'attributes' && t && t.classList && t.classList.contains('snx-box')) continue;   // our own tag toggle
        if (t && t.closest && t.closest('.snx-live-stage')) { _scheduleFixBoxLabels(); return; }
        for (const n of m.addedNodes || []) if (n.querySelector && (n.matches('.snx-live-stage, .snx-box') || n.querySelector('.snx-box'))) { _scheduleFixBoxLabels(); return; }
      }
    }).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-boxes', 'class'] });
  }
}

function _refreshViewerCount(roomId, db) {
  get(ref(db, 'livePresence/' + roomId)).then(snap => {
    const count = _vlCount(snap.exists() ? snap.val() : {});   // VIEWER-LIST-001: people, not screens
    _vlSet(snap.exists() ? snap.val() : {}, 'snxLiveViewerCount');
    try { set(ref(db, 'liveRooms/' + roomId + '/viewerCount'), count); } catch (_) {}
  }).catch(() => {});
}

/* ══════════════════════════════════════════════════════════
   HOST LIVE STAGE UI
════════════════════════════════════════════════════════════ */
function _openHostStage(user, roomId, title, hostName, localStream, db, camOn, micOn) {
  _showOverlay(_buildHostStageHTML(hostName, title, camOn, micOn));

  const video = _el('snxLiveStageVideo');
  if (video) { video.srcObject = localStream; video.muted = true; video.play().catch(() => {}); }

  // ── Box grid init (frontend only — no backend changes) ──
  _attachBoxesOnStageOpen(hostName, localStream);

  _S.hostCountTimer = setInterval(() => {
    const timerEl = _el('snxLiveTimer');
    if (!timerEl) return;
    const el = Math.floor((Date.now() - _S.hostStartedAt) / 1000);
    const h = Math.floor(el/3600), m = Math.floor((el%3600)/60), s = el%60;
    timerEl.textContent = h > 0
      ? h + ':' + String(m).padStart(2,'0') + ':' + String(s).padStart(2,'0')
      : String(m).padStart(2,'0') + ':' + String(s).padStart(2,'0');
  }, 1000);

  const presRef = ref(db, 'livePresence/' + roomId);
  _vlReset(); _vlBind('snxLiveViewerCount');   // VIEWER-LIST-001
  const presCb  = onValue(presRef, (snap) => {
    const count = _vlCount(snap.exists() ? snap.val() : {});
    _vlSet(snap.exists() ? snap.val() : {}, 'snxLiveViewerCount');
    _hostPruneRequests(roomId, db, snap.exists() ? snap.val() : {});   // REQ-FIX-001
    try { set(ref(db, 'liveRooms/' + roomId + '/viewerCount'), count); } catch (_) {}
  });

  const camBtn = _el('snxLiveHostCamBtn');
  if (camBtn) camBtn.addEventListener('click', () => {
    _S.hostCamOn = !_S.hostCamOn;
    // Update local track enabled state (affects P2P viewers immediately)
    if (_S.hostStream) _S.hostStream.getVideoTracks().forEach(t => { t.enabled = _S.hostCamOn; });
    // Also notify SFU (mutes the published track at the SFU level)
    if (_sfuAvailable()) window.snxSfu.setCamMuted(!_S.hostCamOn);
    camBtn.classList.toggle('off', !_S.hostCamOn);
    camBtn.textContent = _S.hostCamOn ? '📷' : '🚫';
    const co = _el('snxLiveStageCamOff');
    if (co) co.classList.toggle('show', !_S.hostCamOn);
  });

  const micBtn = _el('snxLiveHostMicBtn');
  if (micBtn) micBtn.addEventListener('click', () => {
    _S.hostMicOn = !_S.hostMicOn;
    // Update local track enabled state
    if (_S.hostStream) _S.hostStream.getAudioTracks().forEach(t => { t.enabled = _S.hostMicOn; });
    // Also notify SFU
    if (_sfuAvailable()) window.snxSfu.setMicMuted(!_S.hostMicOn);
    micBtn.classList.toggle('off', !_S.hostMicOn);
    micBtn.textContent = _S.hostMicOn ? '🎤' : '🔇';
  });

  const endBtn  = _el('snxLiveEndBtn');
  const confirm = _el('snxLiveEndConfirm');
  if (endBtn && confirm) endBtn.addEventListener('click', () => confirm.classList.add('show'));
  const confirmEnd = _el('snxLiveConfirmEnd');
  if (confirmEnd) confirmEnd.addEventListener('click', () => _endLive(user, roomId, db, presRef, presCb));
  const confirmCancel = _el('snxLiveConfirmCancel');
  if (confirmCancel) confirmCancel.addEventListener('click', () => confirm && confirm.classList.remove('show'));

  _initChat(user, roomId, db, true, null);
  _watchLikes(roomId, db);

  // ── Start host-side request listener ──
  _startHostRequestListener(roomId, user.uid, db);

  // ── Active speaker detection — host stage ──
  // Polls inbound-rtp audio levels from each guest peer every 1.5 s.
  // Adds .snx-box-speaking to the corresponding guest box.
  // Host box is tracked by local mic enabled state.
  const SPEAKER_INTERVAL = 1500;
  const SPEAKER_THRESHOLD = 0.01;
  _S.hostSpeakerTimer = setInterval(async () => {
    for (const [guestUid, peer] of _guestPeers) {
      const box = _boxState.get(guestUid);
      if (!box || !peer.pc || !peer.pc.getStats) continue;
      try {
        const stats = await peer.pc.getStats();
        let level = 0;
        stats.forEach(r => {
          if (r.type === 'inbound-rtp' && r.kind === 'audio') {
            level = Math.max(level, r.audioLevel || 0);
          }
        });
        box.el.classList.toggle('snx-box-speaking', level > SPEAKER_THRESHOLD);
      } catch (_) {}
    }
    // Host self — reflect mic enabled state
    const hostBox = _boxState.get('_host_');
    if (hostBox && _S.hostStream) {
      const at = _S.hostStream.getAudioTracks();
      hostBox.el.classList.toggle('snx-box-speaking', at.length > 0 && at[0].enabled && _S.hostMicOn);
    }
  }, SPEAKER_INTERVAL);

  // ── Shadow Chat Bot AI moderation panel (host only) ──
  _initLiveModerationPanel(roomId);
}

// NOTE: _attachBoxesOnStageOpen is defined later in this file (SNS-2026-BOXES-002).
// The call above is safe because JS hoists function declarations.

function _buildHostStageHTML(hostName, title, camOn, micOn) {
  const ud = _userData();
  const avatarUrl = ud.profileImage || ud.photoURL || '';
  const avatarStyle = avatarUrl ? 'background-image:url(' + _esc(avatarUrl) + ')' : '';
  const avatarText  = avatarUrl ? '' : (hostName ? hostName.charAt(0).toUpperCase() : '?');
  return `
<div class="snx-live-stage is-host">
  <video id="snxLiveStageVideo" playsinline muted autoplay></video>
  <div class="snx-live-cam-off-overlay${camOn ? '' : ' show'}" id="snxLiveStageCamOff">
    <span class="snx-live-cam-off-icon">📷</span><span>Camera off</span>
  </div>
  <div class="snx-live-top-bar">
    <div class="snx-live-host-avatar" style="${avatarStyle}" title="${_esc(hostName)}">${avatarText}</div>
    <div class="snx-live-badge"><span class="live-dot"></span>LIVE</div>
    <div class="snx-live-top-info">
      <div class="snx-live-host-name">${_esc(hostName)}</div>
      ${title ? '<div class="snx-live-stage-title">' + _esc(title) + '</div>' : ''}
    </div>
    <div class="snx-live-top-stats">
      <div class="snx-live-viewer-count" id="snxLiveViewerCount">👁 0</div>
      <div class="snx-live-like-count-top" id="snxLiveLikeCount">⚡ 0</div>
      <div class="snx-live-timer" id="snxLiveTimer">00:00</div>
    </div>
  </div>
  <div class="snx-live-comments-overlay" id="snxLiveChatMessages"></div>
  <div class="snx-live-chat-input-row">
    <input class="snx-live-chat-input" id="snxLiveChatInput" type="text" maxlength="200" placeholder="Say something…" autocomplete="off">
    <button class="snx-live-chat-send" id="snxLiveChatSend">➤</button>
  </div>
  <div class="snx-live-host-controls">
    <button class="snx-live-ctrl-btn${camOn ? '' : ' off'}" id="snxLiveHostCamBtn">${camOn ? '📷' : '🚫'}</button>
    <button class="snx-live-ctrl-btn${micOn ? '' : ' off'}" id="snxLiveHostMicBtn">${micOn ? '🎤' : '🔇'}</button>
    <button class="snx-live-end-btn" id="snxLiveEndBtn">⏹ END LIVE</button>
  </div>
  <div class="snx-live-confirm" id="snxLiveEndConfirm">
    <div class="snx-live-confirm-title">End your Live?</div>
    <div class="snx-live-confirm-sub">Your broadcast will end for all viewers.</div>
    <div class="snx-live-confirm-btns">
      <button class="snx-live-confirm-end" id="snxLiveConfirmEnd">⏹ END LIVE</button>
      <button class="snx-live-confirm-cancel" id="snxLiveConfirmCancel">Keep Live</button>
    </div>
  </div>
</div>`;
}

/* ══════════════════════════════════════════════════════════
   STAGE 8 — END LIVE (host)
════════════════════════════════════════════════════════════ */
// LIVE-RECONNECT-001 — see the note where the room is created.
let _hostEnding = false;
function _hostArmDisconnect(db, roomId) {
  return onDisconnect(ref(db, 'liveRooms/' + roomId)).update({
    status: 'ended', endedAt: serverTimestamp(), lastHeartbeat: 0, endReason: 'disconnect',
  });
}
function _hostWatchConnection(db, roomId) {
  if (_S.hostConnUnsub) { try { _S.hostConnUnsub(); } catch (_) {} }
  _hostEnding = false;
  _hostArmDisconnect(db, roomId).catch(e => _hErr('arm-disconnect', e, 'liveRooms/' + roomId, roomId));
  let wasOffline = false;
  const connRef = ref(db, '.info/connected');
  const connCb  = onValue(connRef, async (snap) => {
    if (snap.val() !== true) { wasOffline = true; return; }
    if (!wasOffline) return;                         // first "connected" — nothing to undo
    wasOffline = false;
    if (_hostEnding || _S.hostRoomId !== roomId) return;
    try {
      await _hostArmDisconnect(db, roomId);
      const st = await get(ref(db, 'liveRooms/' + roomId + '/status'));
      if (_hostEnding || _S.hostRoomId !== roomId) return;
      if (st.val() !== 'live') {
        await update(ref(db, 'liveRooms/' + roomId), {
          status: 'live', endedAt: null, endReason: null, lastHeartbeat: Date.now(),
        });
        _log('Reconnected — live restored: ' + roomId);
      }
    } catch (e) { _hErr('reconnect-restore', e, 'liveRooms/' + roomId, roomId); }
  });
  _S.hostConnUnsub = () => off(connRef, 'value', connCb);
}
function _hostStopWatchingConnection(db, roomId) {
  _hostEnding = true;
  if (_S.hostConnUnsub) { try { _S.hostConnUnsub(); } catch (_) {} _S.hostConnUnsub = null; }
  try { onDisconnect(ref(db, 'liveRooms/' + roomId)).cancel().catch(() => {}); } catch (_) {}
}

async function _endLive(user, roomId, db, presRef, presCb) {
  _hostStopWatchingConnection(db, roomId);   // LIVE-RECONNECT-001
  if (_S.hostEnded) return;
  _S.hostEnded = true;
  _log('Ending live: ' + roomId);
  const _rec = _S.hostRec && _S.hostRec.roomId === roomId ? _S.hostRec : null;   // REPLAY-001
  _S.hostRec = null;
  if (_rec) await _hostReplayStop(roomId);

  if (_S.hostHbTimer)       { clearInterval(_S.hostHbTimer);       _S.hostHbTimer       = null; }
  if (_S.hostCountTimer)    { clearInterval(_S.hostCountTimer);    _S.hostCountTimer    = null; }
  if (_S.hostSpeakerTimer)  { clearInterval(_S.hostSpeakerTimer);  _S.hostSpeakerTimer  = null; }
  if (_S._hostSigOff)       { _S._hostSigOff(); _S._hostSigOff = null; }
  if (_S.hostReqUnsub)      { try { _S.hostReqUnsub(); } catch (_) {} _S.hostReqUnsub = null; }

  if (presRef && presCb) try { off(presRef, 'value', presCb); } catch (_) {}

  for (const key of Object.keys(_S.hostPeers)) {
    if (key.endsWith('_cleanup')) { try { _S.hostPeers[key](); } catch (_) {} }
    else { try { _S.hostPeers[key].close(); } catch (_) {} }
  }
  _S.hostPeers = {};

  // ── Tear down all guest peer connections ──
  _hostCleanupAllGuests(roomId, db);

  // ── Disconnect SFU ──
  if (_sfuAvailable()) {
    try { window.snxSfu.disconnect(); } catch (_) {}
  }
  _S.hostSfuToken = null;
  _S.hostSfuUrl   = null;

  if (_S.hostStream) { _S.hostStream.getTracks().forEach(t => t.stop()); _S.hostStream = null; }

  try {
    await update(ref(db, 'liveRooms/' + roomId), {
      status: 'ended',
      endedAt: serverTimestamp(),
      lastHeartbeat: 0,
      endReason: 'host',        // LIVE-RECONNECT-001: viewers leave at once
    });
  }
  catch (e) { _hErr('end-markEnded', e, 'liveRooms/' + roomId, roomId); }

  try { await remove(ref(db, 'liveSignaling/' + roomId)); } catch (_) {}
  try { await remove(ref(db, 'livePresence/'  + roomId)); } catch (_) {}

  _S.hostRoomId    = null;
  _S.hostSessionId = null;
  _boxState.clear();   // clear box layout state on live end
  _destroyLiveModerationPanel();

  _showOverlay(_buildEndedHTML(true));
  if (_rec) _replayEndPanel(roomId, _S.hostTitle || '');   // REPLAY-001
  const backBtn = _el('snxLiveEndedBack');
  if (backBtn) backBtn.addEventListener('click', () => {
    _closeOverlay();
    if (typeof realmNavTo === 'function') realmNavTo('livePage');
  });

  _log('Live ended cleanly');
}

/* ══════════════════════════════════════════════════════════
   STAGE 4 — LIVE HUB
════════════════════════════════════════════════════════════ */
function _renderHub() {
  console.log('[LIVE] 8 Live RTDB listener attaching');
  _log('[LIVE] list subscription attaching');
  const container = _el('snxLiveHubCards');
  if (!container) {
    _log('[LIVE] list subscription — snxLiveHubCards not found in DOM');
    return;
  }

  const db = _db();
  if (!db) {
    _log('[LIVE] list subscription — _db() null, retrying in 500ms');
    container.innerHTML = '<div class="live-hub-empty"><span class="live-hub-empty-icon">📡</span>Live is loading…</div>';
    setTimeout(() => { if (_db()) _renderHub(); }, 500);
    return;
  }

  // onValue() returns an unsubscribe function — call it (off() with that
  // function never matched, so the old listener was left running).
  if (_S.hubRef && _S.hubCb) {
    try { if (typeof _S.hubCb === 'function') _S.hubCb(); else off(_S.hubRef, 'value', _S.hubCb); } catch (_) {}
  }

  // LIVE-FIX-001: listen to live rooms only, not every room ever made.
  const roomsRef = _liveRoomsQuery(db);
  _log('[LIVE] list subscription ready — listening to liveRooms');
  const hubCb = onValue(roomsRef, (snap) => {
    console.log('[LIVE] 9 Live RTDB first callback');
    container.innerHTML = '';
    if (!snap.exists()) {
      _log('[LIVE] list subscription ready — 0 rooms (snap does not exist)');
      container.innerHTML = '<div class="live-hub-empty"><span class="live-hub-empty-icon">📡</span>No one is live right now.</div>';
      return;
    }
    const active = _filterActiveRooms(snap.val());
    _log('[LIVE] list subscription ready — active rooms: ' + active.length);
    if (!active.length) {
      container.innerHTML = '<div class="live-hub-empty"><span class="live-hub-empty-icon">📡</span>No one is live right now.</div>';
      return;
    }
    active.forEach(room => container.appendChild(_buildHubCard(room)));
  }, (err) => {
    _log('[LIVE] list subscription error — ' + err.code + ': ' + err.message);
    container.innerHTML = '<div class="live-hub-empty"><span class="live-hub-empty-icon">📡</span>Unable to load live streams.</div>';
  });

  _S.hubRef = roomsRef;
  _S.hubCb  = hubCb;
}

function _buildHubCard(room) {
  const card = document.createElement('div');
  card.className = 'live-hub-card';
  const avatar = room.hostAvatar || '';
  const initial = (room.hostName || '?')[0].toUpperCase();
  const avatarStyle = avatar
    ? 'background-image:url(\'' + _esc(avatar) + '\');background-size:cover;background-position:center;'
    : '';
  card.innerHTML = `
    <div class="live-hub-card-thumb">
      <div class="live-hub-card-avatar" style="${avatarStyle}">${avatar ? '' : initial}</div>
      <div class="live-hub-card-badge"><span class="live-dot"></span>LIVE</div>
      <div class="live-hub-card-viewers">👁 ${room.viewerCount || 0}</div>
    </div>
    <div class="live-hub-card-body">
      <div class="live-hub-card-name">${_esc(room.hostName || 'Creator')}</div>
      <div class="live-hub-card-title">${_esc(room.title || 'Shadow Nexus Live')}</div>
    </div>`;
  card.addEventListener('click', () => window.snxLiveOpenViewer(room.roomId));
  return card;
}

/* ══════════════════════════════════════════════════════════
   VIEWER SCREEN
════════════════════════════════════════════════════════════ */

/** Update the viewer status text shown over the video. */
function _setViewerStatus(status) {
  // When the guest stage is open the loader must stay hidden regardless of
  // P2P viewer PC state changes that would otherwise re-show it.
  if (_S._guestStageOpen) return;
  const loaderText = _el('snxViewerLoaderText');
  const loader     = _el('snxViewerLoader');
  const tapBtn     = _el('snxViewerTapToPlay');
  if (!loaderText || !loader) return;

  switch (status) {
    case 'connecting':
      loader.classList.add('show');
      loaderText.textContent = 'Connecting to live…';
      if (tapBtn) tapBtn.style.display = 'none';
      break;
    case 'negotiating':
      loader.classList.add('show');
      loaderText.textContent = 'Negotiating connection…';
      if (tapBtn) tapBtn.style.display = 'none';
      break;
    case 'connected':
      loaderText.textContent = 'Connected — waiting for video…';
      break;
    case 'playing':
      loader.classList.remove('show');
      if (tapBtn) tapBtn.style.display = 'none';
      break;
    case 'tap-to-play':
      loader.classList.remove('show');
      if (tapBtn) tapBtn.style.display = '';
      break;
    case 'failed':
      loader.classList.add('show');
      if (tapBtn) tapBtn.style.display = 'none';
      loaderText.textContent = '⚠️ Live connection failed. Try rejoining.';
      break;
    case 'timeout':
      loader.classList.add('show');
      if (tapBtn) tapBtn.style.display = 'none';
      loaderText.textContent = 'Unable to connect to Live';
      break;
    case 'ended':
      loaderText.textContent = 'Stream ended.';
      loader.classList.add('show');
      if (tapBtn) tapBtn.style.display = 'none';
      break;
    default:
      loaderText.textContent = String(status);
  }
}

async function _openViewerScreen(roomId) {
  _vLog('room-found', 'roomId=' + roomId);
  const db = _db();
  if (!db) { if (typeof toastNotification === 'function') toastNotification('⛔ Service unavailable.'); return; }

  const snap = await get(ref(db, 'liveRooms/' + roomId));
  if (!snap.exists() || snap.val().status !== 'live') {
    if (typeof toastNotification === 'function') toastNotification('⛔ This live has ended.');
    return;
  }
  const room = snap.val();

  _showOverlay(_buildViewerHTML(room));

  const user   = _user();
  // LIVE-FIX-001: the session id starts with the viewer's uid, so the rules
  // can let each viewer write only their own presence/signaling entry.
  const sessId = (user && user.uid ? user.uid + '_' : '') + _uid();
  _S.viewRoomId = roomId;
  _S.viewHostId = room.hostId || null;     // LIVEKIT-001
  _vgStart(roomId, db, user && user.uid);   // GUESTBOX-001: guest boxes for viewers
  _S.viewSessId = sessId;
  _S.viewUnsubs = [];
  // LIVE-RELAY-001: viewers get relay (TURN) servers too — started now, awaited
  // just before the peer connection is made, so it never delays the screen.
  const turnReady = _fetchTurnConfig().catch(() => {});
  let viewerClosed = false;
  _S.viewUnsubs.push(() => { viewerClosed = true; });   // run by _cleanupViewer

  _vLog('room-found', 'roomId=' + roomId + ' sessId=' + sessId);
  _setViewerStatus('connecting');

  // ── Presence ──
  const presPath = 'livePresence/' + roomId + '/' + sessId;
  const presRef  = ref(db, presPath);
  _S.viewPresRef = presRef;
  try {
    await set(presRef, { uid: user.uid, joinedAt: Date.now() });
    onDisconnect(presRef).remove();
  } catch (e) {
    _vErr('presence-set', e, presPath, roomId, sessId);
  }

  const presAllRef = ref(db, 'livePresence/' + roomId);
  _vlReset(); _vlBind('snxViewerCount');   // VIEWER-LIST-001
  const presAllCb  = onValue(presAllRef, (s) => {
    _vlSet(s.exists() ? s.val() : {}, 'snxViewerCount');
  });
  _S.viewUnsubs.push(() => off(presAllRef, 'value', presAllCb));

  // ── SFU viewer path ───────────────────────────────────────────────────────
  // When snxSfu is available, the viewer connects to the mediasoup room as a
  // subscriber.  The SFU streams all publisher tracks — no P2P signaling needed.
  if (_sfuAvailable()) {
    console.log('[SNX LIVE] Media provider:', window.snxSfu.providerType);
    _log('[SFU] Viewer: connecting to room ' + roomId + ' provider: ' + window.snxSfu.providerType);
    try {
      const { token, url: sfuUrl } = await window.snxSfu.fetchToken(
        roomId, user.uid, /* canPublish */ false
      );
      if (viewerClosed || _S.viewSessId !== sessId) throw new Error('viewer closed');
      _S.viewSfuToken = token;
      // LIVEKIT-001: no host video on LiveKit in time (host not on LiveKit, or
      // the connection broke) → switch this viewer to the direct connection.
      let hostVideo = false, waitTimer = null, lostTimer = null;
      const fallBack = (why) => {
        if (waitTimer) { clearTimeout(waitTimer); waitTimer = null; }
        if (lostTimer) { clearTimeout(lostTimer); lostTimer = null; }
        if (viewerClosed || _S.viewSessId !== sessId || !_S.viewSfuToken) return;
        console.warn('[SFU] viewer → direct connection (' + why + ')');
        try { window.snxSfu.disconnect(); } catch (_) {}
        _S.viewSfuToken = null;
        _vg.lk = {}; _vgRender();
        set(ref(db, 'liveSignaling/' + roomId + '/' + sessId + '/viewerReady'), true)
          .catch(e => console.warn('[SFU] viewerReady write failed:', e && e.message));
      };
      const onLost = (why) => {
        if (why === 'disconnected') return fallBack(why);
        // host left LiveKit: they may come back; wait a little first
        if (!lostTimer) lostTimer = setTimeout(() => { lostTimer = null; fallBack(why); }, 15000);
      };
      const onHostVideo = () => {
        hostVideo = true;
        if (waitTimer) { clearTimeout(waitTimer); waitTimer = null; }
        if (lostTimer) { clearTimeout(lostTimer); lostTimer = null; }
      };
      _S.viewUnsubs.push(() => { if (waitTimer) clearTimeout(waitTimer); if (lostTimer) clearTimeout(lostTimer); waitTimer = lostTimer = null; });
      await window.snxSfu.connect({
        sfuUrl,
        token,
        roomName:  roomId,
        uid:       user.uid,
        role:      'viewer',
        callbacks: _buildViewerSfuCallbacks(roomId, _S.viewHostId, onHostVideo, onLost),
      });
      if (viewerClosed || _S.viewSessId !== sessId) {
        if (_S.viewSessId === sessId) { try { window.snxSfu.disconnect(); } catch (_) {} }   // not a newer viewer's connection
        throw new Error('viewer closed');
      }
      if (!hostVideo) waitTimer = setTimeout(() => { waitTimer = null; if (!hostVideo) fallBack('no host video'); }, _LK_HOST_WAIT_MS);
      _log('[SFU] Viewer connected — room: ' + roomId);
      // SFU handles track delivery; no P2P signaling needed for this viewer.
      // We still run presence + chat below (Firebase metadata only).
    } catch (sfuErr) {
      console.error('[SFU] Viewer connect failed — falling back to P2P:', sfuErr.message);
      if (_S.viewSessId === sessId) {
        if (_sfuAvailable()) window.snxSfu.disconnect();
        _S.viewSfuToken = null;
      }
      // Fall through to P2P path
    }
    if (viewerClosed || _S.viewSessId !== sessId) return;   // LIVEKIT-001: closed while connecting
  }

  // ── P2P fallback path — signal host that viewer is ready ─────────────────
  // Runs when SFU is unavailable. The host creates a P2P offer for this viewer.
  _vLog('signaling-started', 'roomId=' + roomId + ' sessId=' + sessId);
  const sigPath = 'liveSignaling/' + roomId + '/' + sessId;
  if (!_S.viewSfuToken) {
    // Only write viewerReady when NOT using SFU (avoids unnecessary host P2P overhead)
    try {
      await set(ref(db, sigPath + '/viewerReady'), true);
      _vLog('viewer-ready-written', 'path=' + sigPath + '/viewerReady');
    } catch (e) {
      _vErr('viewer-ready-written', e, sigPath + '/viewerReady', roomId, sessId);
      console.error('[LIVE-VIEWER] CRITICAL — cannot write viewerReady to liveSignaling/' +
        roomId + '/' + sessId + ' | code=' + (e.code || e.message));
    }
  }

  // ── 30-second connection watchdog (P2P path only) ──
  _S.viewConnTimeout = setTimeout(() => {
    // Fire only if no SFU connection and no P2P connection established
    if (_S.viewSfuToken) return;
    if (!_S.viewPc || _S.viewPc.connectionState === 'connected') return;
    _vLog('connection-state', 'TIMEOUT — no connection after 30s roomId=' + roomId);
    _setViewerStatus('timeout');
    _showViewerTimeoutUI(roomId, sessId, db, room);
  }, 30000);

  // ── Offer listener ──
  const offerRef = ref(db, sigPath + '/offer');
  let pc               = null;
  let remoteDescSet    = false;
  let answerPublished  = false;

  // host ICE: push-keyed, Set-tracked, queued until remoteDescription ready
  const appliedHostCandIds = new Set();
  const pendingHostCands   = [];  // { key, cand } pairs waiting for remoteDesc

  const offerCb = onValue(offerRef, async (s) => {
    if (!s.exists() || pc) return;   // process offer only once
    _vg.slotMids = (s.val() && s.val().slotMids) || null;   // GUESTBOX-001
    _vLog('offer-received', 'roomId=' + roomId);
    _setViewerStatus('negotiating');

    try {
      pc = 'pending';                 // LIVE-RELAY-001: hold the "only once" guard while waiting
      await turnReady;
      if (viewerClosed || _S.viewSessId !== sessId) return;   // viewer left while waiting
      pc = new RTCPeerConnection(_buildIceConfig());
      _S.viewPc = pc;
      _vLog('peer-created', 'roomId=' + roomId);

      // ── ontrack: attach remote stream to video ──
      const remoteStream = new MediaStream();
      pc.ontrack = (event) => {
        _vLog('ontrack', 'kind=' + event.track.kind + ' roomId=' + roomId);
        if (_vgRouteTrack(event)) return;   // a guest slot track, not the host's
        event.streams.forEach(stream => {
          stream.getTracks().forEach(t => {
            if (!remoteStream.getTracks().includes(t)) remoteStream.addTrack(t);
          });
        });
        // GUESTBOX-001: guests already on stage → the host plays in the host
        // box, not in the (hidden) single video, so audio is never doubled.
        if (_vg.boxMode && !_guestStageActive) {
          const hb = _boxState.get('_host_');
          if (hb) {
            if (hb.videoEl.srcObject !== remoteStream) {
              hb.videoEl.srcObject = remoteStream;
              hb.videoEl.muted = false;
              hb.videoEl.play().catch(() => {});
            }
            _setBxState('_host_', 'ready');
          }
          const solo = _el('snxLiveViewerVideo');
          if (solo && !solo.srcObject) solo.srcObject = remoteStream;   // for collapse back to solo
          _clearViewerTimeout();
          _setViewerStatus('playing');
          return;
        }
        const video = _el('snxLiveViewerVideo');
        if (video) {
          if (video.srcObject !== remoteStream) {
            video.srcObject = remoteStream;
            _vLog('stream-attached', 'roomId=' + roomId);
          }
          const playPromise = video.play();
          if (playPromise !== undefined) {
            playPromise
              .then(() => {
                _vLog('video-playing', 'roomId=' + roomId);
                _clearViewerTimeout();
                _setViewerStatus('playing');
              })
              .catch((e) => {
                _vLog('video-playing', 'autoplay-blocked ' + e.name + ' roomId=' + roomId);
                _setViewerStatus('tap-to-play');
                const tapBtn = _el('snxViewerTapToPlay');
                if (tapBtn) {
                  tapBtn.onclick = () => {
                    video.play().then(() => {
                      _vLog('video-playing', 'after-tap roomId=' + roomId);
                      _clearViewerTimeout();
                      _setViewerStatus('playing');
                    }).catch(() => {});
                  };
                }
              });
          }
        }
      };

      // ── Connection state monitoring ──
      pc.oniceconnectionstatechange = () => {
        _vLog('connection-state', 'ice=' + pc.iceConnectionState + ' roomId=' + roomId);
        if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
          _clearViewerTimeout();
          _setViewerStatus('connected');
        } else if (pc.iceConnectionState === 'failed') {
          _vLog('connection-state', 'ICE FAILED roomId=' + roomId);
          _setViewerStatus('failed');
        }
      };

      pc.onconnectionstatechange = () => {
        _vLog('connection-state', pc.connectionState + ' roomId=' + roomId);
        if (pc.connectionState === 'connected') {
          _clearViewerTimeout();
          _setViewerStatus('connected');
        } else if (pc.connectionState === 'failed') {
          _setViewerStatus('failed');
        }
      };

      // ── Viewer ICE candidate publishing — push-keyed children ──
      pc.onicecandidate = async ({ candidate }) => {
        if (!candidate) return;
        _vLog('ice-created', 'roomId=' + roomId);
        const icePath = sigPath + '/viewerCandidates';
        try {
          await set(push(ref(db, icePath)), candidate.toJSON());
          _vLog('ice-created', 'written roomId=' + roomId);
        } catch (e) {
          _vErr('ice-created', e, icePath, roomId, sessId);
        }
      };

      // ── Set remote description (offer) ──
      try {
        await pc.setRemoteDescription(new RTCSessionDescription(s.val()));
        remoteDescSet = true;
        _vLog('remote-description-set', 'roomId=' + roomId);
      } catch (e) {
        _vErr('remote-description-set', e, sigPath + '/offer', roomId, sessId);
        return;
      }

      // ── Flush host ICE candidates queued before remoteDesc was ready ──
      if (pendingHostCands.length > 0) {
        _vLog('ice-applied', 'flushing ' + pendingHostCands.length + ' queued hostCands roomId=' + roomId);
        for (const { key, cand } of pendingHostCands.splice(0)) {
          try {
            await pc.addIceCandidate(new RTCIceCandidate(cand));
            appliedHostCandIds.add(key);
            _vLog('ice-applied', 'flushed hostCand key=' + key + ' roomId=' + roomId);
          } catch (e) {
            _vErr('ice-applied', e, sigPath + '/hostCandidates', roomId, sessId);
          }
        }
      }

      // ── Create and publish answer (only once per session) ──
      if (!answerPublished) {
        let answer;
        try {
          answer = await pc.createAnswer();
          _vLog('answer-created', 'roomId=' + roomId);
        } catch (e) {
          _vErr('answer-created', e, sigPath + '/answer', roomId, sessId);
          return;
        }

        try {
          await pc.setLocalDescription(answer);
        } catch (e) {
          _vErr('answer-written', e, sigPath + '/answer', roomId, sessId);
          return;
        }

        try {
          await set(ref(db, sigPath + '/answer'), { type: answer.type, sdp: answer.sdp });
          answerPublished = true;
          _vLog('answer-written', 'roomId=' + roomId);
        } catch (e) {
          _vErr('answer-written', e, sigPath + '/answer', roomId, sessId);
        }
      }

    } catch (e) {
      _vErr('peer-created', e, sigPath, roomId, sessId);
    }
  });
  _S.viewUnsubs.push(() => off(offerRef, 'value', offerCb));

  // ── Host ICE candidates — push-keyed children, Set-tracked, queued until remoteDesc ──
  const hostCandRef = ref(db, sigPath + '/hostCandidates');
  const hostCandCb  = onValue(hostCandRef, async (s) => {
    if (!s.exists()) return;
    const all = s.val();
    for (const [key, cand] of Object.entries(all)) {
      if (appliedHostCandIds.has(key)) continue;
      _vLog('ice-received', 'hostCand key=' + key + ' roomId=' + roomId);
      if (!remoteDescSet || !pc) {
        pendingHostCands.push({ key, cand });
        appliedHostCandIds.add(key);   // prevent double-queuing
        _vLog('ice-received', 'queued hostCand key=' + key + ' (no remoteDesc yet) roomId=' + roomId);
      } else {
        try {
          await pc.addIceCandidate(new RTCIceCandidate(cand));
          appliedHostCandIds.add(key);
          _vLog('ice-applied', 'hostCand key=' + key + ' roomId=' + roomId);
        } catch (e) {
          _vErr('ice-applied', e, sigPath + '/hostCandidates', roomId, sessId);
        }
      }
    }
  });
  _S.viewUnsubs.push(() => off(hostCandRef, 'value', hostCandCb));

  // ── Room status — host may end Live ──
  const statusRef = ref(db, 'liveRooms/' + roomId + '/status');
  // LIVE-RECONNECT-001: an end caused by the host's connection dropping
  // ('disconnect') waits 20 s for the host to come back; any other end
  // (End button, or an older app that sets no reason) closes at once.
  let endGrace = null;
  const statusCb  = onValue(statusRef, async (s) => {
    const st = s.exists() ? s.val() : null;
    if (st === 'live') {
      if (endGrace) {
        clearTimeout(endGrace); endGrace = null;
        _vLog('host-reconnected', 'roomId=' + roomId);
        if (typeof toastNotification === 'function') toastNotification('✅ The host is back.');
      }
      return;
    }
    if (st !== 'ended' || endGrace) return;
    let reason = null;
    try { reason = (await get(ref(db, 'liveRooms/' + roomId + '/endReason'))).val(); } catch (_) {}
    if (reason !== 'disconnect') { _onViewerHostEnded(); return; }
    _vLog('host-connection-lost', 'roomId=' + roomId + ' — waiting 20 s');
    if (typeof toastNotification === 'function') toastNotification('📶 The host lost connection — waiting for them to come back…');
    endGrace = setTimeout(async () => {
      endGrace = null;
      let back = false;
      try { back = (await get(statusRef)).val() === 'live'; } catch (_) {}
      if (!back) _onViewerHostEnded();
    }, 20000);
  });
  _S.viewUnsubs.push(() => { off(statusRef, 'value', statusCb); if (endGrace) { clearTimeout(endGrace); endGrace = null; } });

  _initChat(user, roomId, db, false, (unsub) => {
    _S.viewUnsubs.push(unsub);
  });

  // Reset local like counters for this session
  _S._likeLocalCount  = 0;
  _S._likeServerCount = 0;
  _S._likePending     = 0;
  if (_S._likeFlushTimer) { clearTimeout(_S._likeFlushTimer); _S._likeFlushTimer = null; }

  _watchLikes(roomId, db);

  // ── Multi-tap reaction zone (covers video body) ──
  const tapZone = _el('snxViewerTapZone');
  if (tapZone) {
    let _tapCount = 0;
    let _tapResetTimer = null;
    const _onTap = (e) => {
      // Block taps that originate on interactive elements
      const tag = (e.target || e.srcElement || {}).tagName || '';
      if (['BUTTON','INPUT','A'].includes(tag.toUpperCase())) return;
      const clientX = e.touches ? e.touches[0].clientX : e.clientX;
      const clientY = e.touches ? e.touches[0].clientY : e.clientY;
      _tapCount++;
      const rapid = _tapCount >= 4;
      _tapLike(roomId, db, clientX, clientY, rapid);
      // Reset rapid-tap counter after 800ms of no taps
      if (_tapResetTimer) clearTimeout(_tapResetTimer);
      _tapResetTimer = setTimeout(() => { _tapCount = 0; }, 800);
    };
    tapZone.addEventListener('click',      _onTap, { passive: true });
    tapZone.addEventListener('touchstart', _onTap, { passive: true });
  }

  // Leave button is now in the top bar (back button)
  const leaveBtn = _el('snxLiveLeaveBtn');
  if (leaveBtn) leaveBtn.addEventListener('click', () => _leaveViewer(roomId, sessId, db));

  // ── Request to Join button (viewer side, frontend only) ──
  // Backend hook not available — see report below.
  setTimeout(() => _attachRequestBtn(roomId, db), 0);
}

/** Clear the 30-second connection watchdog when connection succeeds or video plays. */
function _clearViewerTimeout() {
  if (_S.viewConnTimeout) { clearTimeout(_S.viewConnTimeout); _S.viewConnTimeout = null; }
}

/**
 * Show "Unable to connect to Live" UI with Retry and Leave buttons.
 * Retry cleanly destroys the failed peer and re-starts signaling without page reload.
 */
function _showViewerTimeoutUI(roomId, sessId, db, room) {
  const loader     = _el('snxViewerLoader');
  const loaderText = _el('snxViewerLoaderText');
  if (!loaderText) return;

  // Replace loader content with timeout message + action buttons
  loaderText.innerHTML =
    'Unable to connect to Live' +
    '<div style="margin-top:14px;display:flex;gap:10px;justify-content:center;">' +
      '<button id="snxViewerRetryBtn" style="padding:10px 22px;background:#0ae;color:#fff;border:none;border-radius:24px;font-weight:800;font-size:13px;cursor:pointer;">↻ RETRY</button>' +
      '<button id="snxViewerLeaveBtn2" style="padding:10px 22px;background:rgba(255,255,255,0.15);color:#fff;border:1px solid rgba(255,255,255,0.3);border-radius:24px;font-size:13px;cursor:pointer;">✕ LEAVE</button>' +
    '</div>';

  const retryBtn = _el('snxViewerRetryBtn');
  const leaveBtn = _el('snxViewerLeaveBtn2');

  if (retryBtn) retryBtn.addEventListener('click', async () => {
    _vLog('connection-state', 'RETRY requested roomId=' + roomId);
    // Clean up existing peer and signaling
    _cleanupViewer();
    if (_S.viewPresRef) {
      try { await remove(_S.viewPresRef); } catch (_) {}
      _S.viewPresRef = null;
    }
    try { await remove(ref(db, 'liveSignaling/' + roomId + '/' + sessId)); } catch (_) {}
    // Re-open viewer screen — this generates a new sessId and full fresh attempt
    _openViewerScreen(roomId);
  });

  if (leaveBtn) leaveBtn.addEventListener('click', () => _leaveViewer(roomId, sessId, db));
}

function _onViewerHostEnded() {
  _cleanupViewer();
  _setViewerStatus('ended');
  _showOverlay(_buildEndedHTML(false));
  const backBtn = _el('snxLiveEndedBack');
  if (backBtn) backBtn.addEventListener('click', () => {
    _closeOverlay();
    if (typeof realmNavTo === 'function') realmNavTo('livePage');
  });
}

function _cleanupViewer() {
  _clearViewerTimeout();
  // Flush any pending batched likes immediately on cleanup
  if (_S._likeFlushTimer) { clearTimeout(_S._likeFlushTimer); _S._likeFlushTimer = null; }
  if (_S.viewPc) { try { _S.viewPc.close(); } catch (_) {} _S.viewPc = null; }
  for (const fn of _S.viewUnsubs) { try { fn(); } catch (_) {} }
  _S.viewUnsubs = [];
  // Disconnect viewer from SFU
  if (_S.viewSfuToken && _sfuAvailable()) {
    try { window.snxSfu.disconnect(); } catch (_) {}
  }
  _S.viewSfuToken = null;
  // REQ-FIX-001: leaving withdraws a request the host hasn't answered
  if (_S.viewReq && _S.viewReq.state === 'waiting') _viewerWithdrawRequest('left');
  // Clean up any pending Request-to-Join status listener
  if (_S.viewReqUnsub) { try { _S.viewReqUnsub(); } catch (_) {} _S.viewReqUnsub = null; }
  // Stop guest stage (does NOT recurse — _guestViewerCleanup is called below)
  if (_guestStageActive) {
    _guestStageActive = false;
    _S._guestStageOpen = false;
    _stopGuestSpeakerDetection();
    const stage = _getStage();
    if (stage) {
      stage.classList.remove('is-guest-stage');
      const dock = stage.querySelector('.snx-guest-controls');
      if (dock) dock.remove();
      delete stage.dataset.boxes;
      delete stage.dataset.layout;
    }
  } else {
    _S._guestStageOpen = false;
  }
  // Clean up guest connection if viewer was in a guest box
  _guestViewerCleanup();
  _boxState.clear();   // clear box layout state on viewer leave
}

async function _leaveViewer(roomId, sessId, db) {
  _cleanupViewer();
  if (_S.viewPresRef) { try { await remove(_S.viewPresRef); } catch (_) {} _S.viewPresRef = null; }
  try { await remove(ref(db, 'liveSignaling/' + roomId + '/' + sessId)); } catch (_) {}
  _closeOverlay();
}

function _buildViewerHTML(room) {
  const avatarUrl  = room.hostAvatar || '';
  const avatarStyle = avatarUrl ? 'background-image:url(' + _esc(avatarUrl) + ')' : '';
  const avatarText  = avatarUrl ? '' : ((room.hostName || 'C').charAt(0).toUpperCase());
  return `
<div class="snx-live-stage">
  <video id="snxLiveViewerVideo" playsinline autoplay></video>
  <div class="snx-live-tap-zone" id="snxViewerTapZone"></div>
  <div class="snx-live-top-bar">
    <button class="snx-live-back-btn" id="snxLiveLeaveBtn">←</button>
    <div class="snx-live-host-avatar" style="${avatarStyle}">${avatarText}</div>
    <div class="snx-live-badge"><span class="live-dot"></span>LIVE</div>
    <div class="snx-live-top-info">
      <div class="snx-live-host-name">${_esc(room.hostName || 'Creator')}</div>
      ${room.title ? '<div class="snx-live-stage-title">' + _esc(room.title) + '</div>' : ''}
    </div>
    <div class="snx-live-top-stats">
      <div class="snx-live-viewer-count" id="snxViewerCount">👁 0</div>
      <div class="snx-live-like-count-top" id="snxLiveLikeCount">⚡ 0</div>
    </div>
  </div>
  <div class="snx-live-comments-overlay" id="snxLiveChatMessages"></div>
  <div class="snx-live-chat-input-row">
    <input class="snx-live-chat-input" id="snxLiveChatInput" type="text" maxlength="200" placeholder="Say something…" autocomplete="off">
    <button class="snx-live-chat-send" id="snxLiveChatSend">➤</button>
  </div>
  <div class="snx-live-loader show" id="snxViewerLoader">
    <div class="snx-live-loader-brand">Shadow Nexus</div>
    <div class="snx-live-nexus-ring"></div>
    <div class="snx-live-loader-title">NEXUS <span>LIVE</span></div>
    <div class="snx-live-loader-text" id="snxViewerLoaderText">Connecting to broadcast…</div>
  </div>
  <button id="snxViewerTapToPlay" style="display:none;position:absolute;bottom:90px;left:50%;transform:translateX(-50%);z-index:40;padding:12px 28px;background:rgba(0,174,239,0.92);color:#fff;border:none;border-radius:30px;font-size:14px;font-weight:800;letter-spacing:1px;cursor:pointer;backdrop-filter:blur(8px);">▶ TAP TO PLAY LIVE</button>
  <div id="snxViewerMsg" style="display:none;position:absolute;bottom:80px;left:50%;transform:translateX(-50%);background:rgba(0,0,0,0.7);color:#fff;padding:8px 16px;border-radius:10px;font-size:12px;z-index:40;white-space:nowrap;"></div>
</div>`;
}

/* ══════════════════════════════════════════════════════════
   STAGE 6 — CHAT
════════════════════════════════════════════════════════════ */
/* Max visible comment nodes in the overlay */
const _CHAT_MAX_VISIBLE = 12;
/* After this many ms a comment starts fading */
const _CHAT_MSG_TTL_MS  = 15000;

function _initChat(user, roomId, db, isHost, storeUnsub) {
  const msgsEl  = _el('snxLiveChatMessages');
  const inputEl = _el('snxLiveChatInput');
  const sendBtn = _el('snxLiveChatSend');
  if (!msgsEl) return;

  const chatRef = ref(db, 'liveChats/' + roomId);
  const q = query(chatRef, limitToLast(100));
  const cb = onValue(q, (snap) => {
    if (!snap.exists()) return;
    const msgs = Object.values(snap.val());
    const recent = msgs.slice(-_CHAT_MAX_VISIBLE);
    // Rebuild only if content changed (avoid flicker on every new message)
    msgsEl.innerHTML = '';
    recent.forEach(msg => {
      const div = document.createElement('div');
      div.className = 'snx-live-chat-msg';
      div.innerHTML = '<span class="msg-user">' + _esc(msg.username || 'User') + '</span>' + _esc(msg.text || '');
      msgsEl.appendChild(div);
      // Schedule fade-out for older messages
      if (_CHAT_MSG_TTL_MS > 0) {
        setTimeout(() => {
          if (div.parentNode) {
            div.classList.add('fading-out');
            setTimeout(() => { if (div.parentNode) div.remove(); }, 500);
          }
        }, _CHAT_MSG_TTL_MS);
      }
    });
  });

  if (!isHost && storeUnsub) storeUnsub(() => off(q, 'value', cb));

  async function _sendMsg() {
    const text = inputEl ? inputEl.value.trim() : '';
    if (!text) return;
    if (inputEl) inputEl.value = '';
    const ud = _userData();
    const username = ud.displayName || ud.username || user.displayName || 'User';

    // ── Shadow Chat Bot AI moderation — asynchronous, non-blocking ──────────
    // Runs AFTER the comment is cleared from the input so there is no
    // perceptible delay. snxAIScan writes to aiModerationLog, issues warnings,
    // and may return true (blocked) for hard violations.
    // If AI is unavailable Live continues normally — this is fire-and-forget.
    let _aiBlocked = false;
    if (typeof window.snxAIScan === 'function' && window._aiModerationEnabled !== false) {
      try {
        _aiBlocked = await window.snxAIScan(text, 'live comment');
      } catch (_) { /* AI failure never blocks Live */ }
    }
    if (_aiBlocked) return;   // hard-blocked by AI (e.g. threats) — do not send

    try {
      await set(push(chatRef), { uid: user.uid, username, text, createdAt: Date.now() });
    } catch (e) { _err('chat','RTDB','push', e.name, e.message); }

    // ── Notify host moderation panel of any flag ──────────────────────────
    // _aiBlocked is already false here (returned above if true).
    // snxAIScan warns for warn-severity content but still returns false —
    // surface those flags in the host panel via the moderation log listener.
  }

  if (sendBtn) sendBtn.addEventListener('click', _sendMsg);
  if (inputEl) inputEl.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); _sendMsg(); } });
}

/* ══════════════════════════════════════════════════════════
   STAGE 7 — LIKES
════════════════════════════════════════════════════════════ */
/* ── Like count display helper ── */
function _fmtLikes(n) {
  if (n >= 1000000) return (n / 1000000).toFixed(1) + 'M';
  if (n >= 1000)      return (n / 1000).toFixed(1) + 'k';
  return String(n);
}

function _watchLikes(roomId, db) {
  const likeRef = ref(db, 'liveRooms/' + roomId + '/likeCount');
  onValue(likeRef, (snap) => {
    const serverCount = snap.exists() ? (snap.val() || 0) : 0;
    // Reconcile: show max(server, local optimistic) so UI never jumps backwards
    _S._likeServerCount = serverCount;
    const display = Math.max(serverCount, _S._likeLocalCount || 0);
    const el = _el('snxLiveLikeCount');
    if (el) el.textContent = '⚡ ' + _fmtLikes(display);
  });
}

/* ── Multi-tap like state ── */
const _LIKE_FLUSH_MS = 1200; // debounce window before writing to Firebase

function _tapLike(roomId, db, x, y, rapid) {
  // 1. Increment local optimistic counter immediately
  _S._likeLocalCount = (_S._likeLocalCount || 0) + 1;
  const display = Math.max(_S._likeLocalCount, _S._likeServerCount || 0);
  const el = _el('snxLiveLikeCount');
  if (el) el.textContent = '⚡ ' + _fmtLikes(display);

  // 2. Spawn Nexus energy burst at tap location
  _animateNexusBurst(x, y, rapid);

  // 3. Accumulate pending likes for batched Firebase write
  _S._likePending = (_S._likePending || 0) + 1;
  if (_S._likeFlushTimer) clearTimeout(_S._likeFlushTimer);
  _S._likeFlushTimer = setTimeout(() => _flushLikes(roomId, db), _LIKE_FLUSH_MS);
}

async function _flushLikes(roomId, db) {
  const pending = _S._likePending || 0;
  if (!pending) return;
  _S._likePending = 0;
  _S._likeFlushTimer = null;
  const likeRef = ref(db, 'liveRooms/' + roomId + '/likeCount');
  try {
    const snap = await get(likeRef);
    const current = snap.exists() ? (snap.val() || 0) : 0;
    await set(likeRef, current + pending);
  } catch (_) {}
}

/* ── Shadow Nexus energy burst animation ── */
function _animateNexusBurst(x, y, strong) {
  const burst = document.createElement('div');
  burst.className = 'snx-nexus-burst' + (strong ? ' strong' : '');
  burst.style.left = x + 'px';
  burst.style.top  = y + 'px';
  document.body.appendChild(burst);
  setTimeout(() => burst.remove(), 600);
}

/* ══════════════════════════════════════════════════════════
   ENDED SCREEN
════════════════════════════════════════════════════════════ */
function _buildEndedHTML(isHost) {
  return `
<div class="snx-live-ended">
  <span class="snx-live-ended-icon">📴</span>
  <div class="snx-live-ended-title">${isHost ? 'Live Ended' : 'Stream Ended'}</div>
  <div class="snx-live-ended-sub">${isHost
    ? 'Your broadcast has ended. Your viewers have been notified.'
    : 'This live stream has ended. Thanks for watching!'}</div>
  <button class="snx-live-ended-back" id="snxLiveEndedBack">← Back to Live Hub</button>
</div>`;
}

/* ══════════════════════════════════════════════════════════
   DYNAMIC BOX LAYOUT MANAGER  (SNS-2026-BOXES-002)

   Frontend-only.  No backend modifications.

   MAX_GUEST_BOXES = 4   (host is NOT counted against this limit)
   Max total on screen   = 5  (1 host + 4 guests)

   Two data attributes on .snx-live-stage drive all CSS layout:
     data-boxes   = total active participants (1–5)
     data-layout  = auto | spotlight | grid | guestrow | focus

   Box entry map:
     _boxState  Map<uid, { uid, name, role, state, el, videoEl }>

   Layout state:
     _currentLayout  string  — one of the 5 layout keys
     _focusedUid     string|null  — uid of focused participant in focus mode

   Public window.snxBoxManager API (called by future backend integration):
     addGuest(uid, name, stream|null)
     setGuestStream(uid, stream)
     setGuestState(uid, 'connecting'|'ready'|'disconnected')
     removeGuest(uid)
     setHostCamState(bool)
     showRequestBtn(bool)
     showRequestCard(uid, name, avatar, onAccept?, onDecline?)
     dismissRequestCard(uid)
     setLayout(layoutKey)     — programmatic layout change
     setFocus(uid)            — set focused participant in focus mode
════════════════════════════════════════════════════════════ */

// ── Configuration ──
const MAX_GUEST_BOXES = 4;   // host is separate; guests only
const _LAYOUTS = ['auto', 'spotlight', 'grid', 'guestrow', 'focus'];
const _LAYOUT_META = [
  { key: 'auto',       icon: '⬡', name: 'Auto',           desc: 'Smart arrangement' },
  { key: 'spotlight',  icon: '★', name: 'Host Spotlight',  desc: 'Host large, guests side' },
  { key: 'grid',       icon: '⊞', name: 'Equal Grid',      desc: 'All equal size' },
  { key: 'guestrow',   icon: '▬', name: 'Guest Row',       desc: 'Host top, guests below' },
  { key: 'focus',      icon: '◎', name: 'Focus Mode',      desc: 'Tap to spotlight anyone' },
];

/** Internal box state */
const _boxState = new Map();     // uid → { uid, name, role, state, el, videoEl }
let _currentLayout = 'auto';
let _focusedUid    = null;       // uid of focused participant (focus mode)

// ── DOM helpers ──
function _getStage() {
  return document.querySelector('.snx-live-stage') || null;
}

function _ensureBoxGrid() {
  const stage = _getStage();
  if (!stage) return null;
  let grid = stage.querySelector('.snx-live-boxes');
  if (!grid) {
    grid = document.createElement('div');
    grid.className = 'snx-live-boxes';
    stage.insertBefore(grid, stage.firstChild);
  }
  return grid;
}

// ── Build host box (called once when host stage opens) ──
function _initHostBox(hostName, localStream) {
  const grid = _ensureBoxGrid();
  if (!grid) return;
  if (_boxState.has('_host_')) return;

  const box = _buildBox('_host_', hostName || 'Host', 'host');
  grid.appendChild(box.el);
  _boxState.set('_host_', box);

  if (localStream) {
    box.videoEl.srcObject = localStream;
    box.videoEl.muted = true;
    box.videoEl.play().catch(() => {});
    _setBxState('_host_', 'ready');
  }
  _recalcLayout();
}

// ── Build a single .snx-box element ──
function _buildBox(uid, name, role) {
  const el = document.createElement('div');
  el.className = 'snx-box';
  el.dataset.uid   = uid;
  el.dataset.role  = role;
  el.dataset.state = 'connecting';

  // Video
  const videoEl = document.createElement('video');
  videoEl.setAttribute('playsinline', '');
  videoEl.setAttribute('autoplay', '');
  // Host box is always muted (prevents local echo).
  // Guest boxes are NOT muted — host must hear guest audio.
  if (role === 'host') videoEl.muted = true;
  el.appendChild(videoEl);

  // Label  ("★ HOST • NAME" or "NAME")
  const label = document.createElement('div');
  label.className = 'snx-box-label';
  label.textContent = role === 'host'
    ? ('★ HOST' + (name ? ' • ' + name : ''))
    : (name || 'Guest');   // textContent — no HTML escaping needed (was shown as &amp;)
  el.appendChild(label);

  // Connecting overlay
  const connEl = document.createElement('div');
  connEl.className = 'snx-box-connecting show';
  connEl.innerHTML =
    '<div class="snx-box-conn-ring"></div>' +
    '<div class="snx-box-conn-name">' + _esc(name || '') + '</div>' +
    '<div class="snx-box-conn-text">Connecting…</div>';
  el.appendChild(connEl);

  // Cam-off overlay (GUESTBOX-001: shows the person's initial)
  const camOffEl = document.createElement('div');
  camOffEl.className = 'snx-box-cam-off';
  camOffEl.innerHTML = '<span class="snx-box-cam-off-avatar">' + _esc(((name || '?').trim()[0] || '?').toUpperCase()) + '</span>' +
    '<span class="snx-box-cam-off-icon">📷</span><span>Camera off</span>';
  el.appendChild(camOffEl);

  // Mic-muted badge (GUESTBOX-001)
  const micOffEl = document.createElement('div');
  micOffEl.className = 'snx-box-mic-off';
  micOffEl.setAttribute('aria-label', 'Microphone muted');
  micOffEl.textContent = '🔇';
  el.appendChild(micOffEl);

  // Disconnected overlay
  const discEl = document.createElement('div');
  discEl.className = 'snx-box-disconnected';
  discEl.innerHTML =
    '<span class="snx-box-disconnected-icon">📡</span>' +
    '<span class="snx-box-disconnected-text">Connection lost…</span>';
  el.appendChild(discEl);

  // Focus-tap overlay (only interactive in focus mode — CSS z-index handles it)
  const tapEl = document.createElement('div');
  tapEl.className = 'snx-box-focus-tap';
  tapEl.addEventListener('click', () => {
    const stage = _getStage();
    if (stage && stage.dataset.layout === 'focus') {
      window.snxBoxManager.setFocus(uid);
    }
  });
  el.appendChild(tapEl);

  // HOST-ONLY: Remove Guest button
  // Visible only when the stage has class .is-host (CSS) AND only present
  // in the DOM when role === 'guest' — host cannot remove themselves.
  if (role === 'guest') {
    const removeBtn = document.createElement('button');
    removeBtn.className = 'snx-box-remove-btn';
    removeBtn.setAttribute('aria-label', 'Remove guest');
    removeBtn.textContent = '✕';
    removeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      // Double-check we are on the host stage before acting
      const stage = _getStage();
      if (!stage || !stage.classList.contains('is-host')) return;
      // Use existing backend cleanup
      const roomId = _S.hostRoomId;
      const db     = _db();
      if (roomId && db) {
        _hostCleanupGuest(uid, roomId, db);
      }
      window.snxBoxManager.removeGuest(uid);
    });
    el.appendChild(removeBtn);
  }

  return { uid, name, role, state: 'connecting', el, videoEl };
}

// ── Set box visual state ──
// state: 'connecting' | 'ready' | 'disconnected' | 'failed'
function _setBxState(uid, state) {
  const box = _boxState.get(uid);
  if (!box) return;
  box.state = state;
  box.el.dataset.state = state;
  const conn = box.el.querySelector('.snx-box-connecting');
  const disc = box.el.querySelector('.snx-box-disconnected');
  if (conn) conn.classList.toggle('show', state === 'connecting');
  if (disc) {
    if (state === 'disconnected') {
      disc.classList.add('show');
      const txt = disc.querySelector('.snx-box-disconnected-text');
      if (txt) txt.textContent = 'Connection lost…';
    } else if (state === 'failed') {
      disc.classList.add('show');
      const txt = disc.querySelector('.snx-box-disconnected-text');
      if (txt) txt.textContent = 'CONNECTION FAILED';
    } else if (state === 'reconnecting') {
      disc.classList.add('show');
      const txt = disc.querySelector('.snx-box-disconnected-text');
      if (txt) txt.textContent = 'Reconnecting…';
    } else {
      disc.classList.remove('show');
    }
  }
}

// ── Mic / camera indicators on a box (GUESTBOX-001) ──
function _setBoxMedia(uid, mic, cam) {
  const box = _boxState.get(uid);
  if (!box) return;
  const m = box.el.querySelector('.snx-box-mic-off');
  if (m) m.classList.toggle('show', mic === false);
  const c = box.el.querySelector('.snx-box-cam-off');
  if (c) c.classList.toggle('show', cam === false);
  box.el.dataset.mic = mic === false ? 'off' : 'on';
  box.el.dataset.cam = cam === false ? 'off' : 'on';
}

// ── Recalculate data-boxes + data-layout on stage element ──
function _recalcLayout() {
  const stage = _getStage();
  if (!stage) return;

  const total = _boxState.size;   // includes host

  // Hard cap guard — log unexpected overflow, never crash or show extra boxes
  const guests = [..._boxState.values()].filter(b => b.role === 'guest');
  if (guests.length > MAX_GUEST_BOXES) {
    console.warn('[SNX-BOXES] Guest count (' + guests.length + ') exceeds MAX_GUEST_BOXES (' + MAX_GUEST_BOXES + ').');
  }

  // data-boxes = min(total, 1 host + MAX_GUEST_BOXES)
  const displayed = Math.min(total, 1 + MAX_GUEST_BOXES);
  stage.dataset.boxes  = displayed > 0 ? String(displayed) : '1';
  stage.dataset.layout = _currentLayout;

  // Show/hide the Layout button (only useful with ≥2 participants, host stage only)
  const layoutBtn = stage.querySelector('.snx-live-layout-btn');
  if (layoutBtn) layoutBtn.classList.toggle('visible', displayed >= 2 && stage.classList.contains('is-host'));

  // In focus mode, ensure the focused uid still has the class
  _applyFocusClass();
}

// ── Apply/remove .snx-box-focused class to the correct box ──
function _applyFocusClass() {
  const stage = _getStage();
  if (!stage) return;

  // Default focus target: host
  const focusTarget = _focusedUid || '_host_';

  _boxState.forEach((box) => {
    box.el.classList.toggle('snx-box-focused', box.uid === focusTarget);
  });
}

// ── Attach all host-side chrome to the stage after overlay renders ──
function _attachBoxesOnStageOpen(hostName, localStream) {
  setTimeout(() => {
    _boxState.clear();
    _currentLayout = 'auto';
    _focusedUid    = null;
    _ensureBoxGrid();
    _initHostBox(hostName, localStream);
    _attachRequestQueue();
    _attachLayoutPicker();
  }, 0);
}

// ── Inject guest request queue element ──
function _attachRequestQueue() {
  const stage = _getStage();
  if (!stage || stage.querySelector('.snx-live-req-queue')) return;
  const queue = document.createElement('div');
  queue.className = 'snx-live-req-queue';
  queue.id = 'snxLiveReqQueue';
  stage.appendChild(queue);
}

// ── Inject Layout picker button + panel (host only) ──
function _attachLayoutPicker() {
  const stage = _getStage();
  if (!stage || !stage.classList.contains('is-host')) return;
  if (stage.querySelector('.snx-live-layout-btn')) return;

  // Button
  const btn = document.createElement('button');
  btn.className = 'snx-live-layout-btn';
  btn.id = 'snxLiveLayoutBtn';
  btn.setAttribute('aria-label', 'Switch layout');
  btn.innerHTML = '⬡ Layout';

  // Panel
  const panel = document.createElement('div');
  panel.className = 'snx-live-layout-panel';
  panel.id = 'snxLiveLayoutPanel';

  _LAYOUT_META.forEach(({ key, icon, name, desc }) => {
    const opt = document.createElement('div');
    opt.className = 'snx-layout-option' + (key === _currentLayout ? ' active' : '');
    opt.dataset.layout = key;
    opt.innerHTML =
      '<span class="snx-layout-option-icon">' + icon + '</span>' +
      '<div><div class="snx-layout-option-name">' + name + '</div>' +
      '<div class="snx-layout-option-desc">' + desc + '</div></div>';
    opt.addEventListener('click', () => {
      window.snxBoxManager.setLayout(key);
      panel.classList.remove('open');
    });
    panel.appendChild(opt);
  });

  // Toggle panel on button click
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    panel.classList.toggle('open');
  });
  // Close panel when clicking outside
  document.addEventListener('click', () => panel.classList.remove('open'));

  stage.appendChild(btn);
  stage.appendChild(panel);
}

// ── Update active state in the panel ──
function _syncLayoutPanel(layoutKey) {
  const panel = _el('snxLiveLayoutPanel');
  if (!panel) return;
  panel.querySelectorAll('.snx-layout-option').forEach(opt => {
    opt.classList.toggle('active', opt.dataset.layout === layoutKey);
  });
}

// ── Inject "Request to Join" button in viewer HTML ──
function _attachRequestBtn(roomId, db) {
  const stage = _getStage();
  if (!stage || stage.classList.contains('is-host')) return;
  if (stage.querySelector('.snx-live-request-btn')) return;

  const btn = document.createElement('button');
  btn.className = 'snx-live-request-btn';
  btn.id = 'snxLiveRequestBtn';
  btn.textContent = '🎙 Request to Join';
  btn.setAttribute('aria-label', 'Request to join this live');

  btn.addEventListener('click', () => _viewerSendRequest(roomId, db, btn));

  stage.appendChild(btn);
}

/* ── VIEWER: withdraw a waiting request (REQ-FIX-001) ──
   Used for cancel, the 2-minute timeout, and leaving the live. Deletes the
   viewer's own request in Firestore and RTDB (the rules allow it), so the
   host's card disappears and a new request can be sent later. */
const _REQ_WAIT_MS = 120000;
async function _viewerWithdrawRequest(why) {
  const r = _S.viewReq;
  if (!r || r.state !== 'waiting') return;
  r.state = 'withdrawn';
  if (r.timer) clearTimeout(r.timer);
  if (_S.viewReqUnsub) { try { _S.viewReqUnsub(); } catch (_) {} _S.viewReqUnsub = null; }
  if (r.btn) { r.btn.dataset.reqPending = ''; r.btn.textContent = '🎙 Request to Join'; r.btn.disabled = false; }
  console.log('[BoxRequest] withdrawn (' + why + ') — requestId:', r.requestId);
  const fs = window._snxFirestore, db = _db();
  const jobs = [];
  if (fs && fs.deleteDoc && fs.doc && fs.db) jobs.push(fs.deleteDoc(fs.doc(fs.db, 'boxRequests', r.requestId)).catch(() => {}));
  if (db) jobs.push(remove(ref(db, 'guestRequests/' + r.roomId + '/' + r.uid)).catch(() => {}));
  await Promise.all(jobs);
}

/* ── VIEWER: Send a Request-to-Join ── */
async function _viewerSendRequest(roomId, db, btn) {
  // ── Auth guard ──
  const user = _user();
  if (!user || !user.uid) {
    console.warn('[BoxRequest] User not authenticated — cannot send request.');
    if (typeof toastNotification === 'function') toastNotification('⛔ Please sign in to request a box.');
    return;
  }
  if (user.isAnonymous) {
    if (typeof toastNotification === 'function') toastNotification('⛔ Sign in with an account to request a box.');
    return;
  }

  // ── Room guard ──
  if (!roomId) {
    console.warn('[BoxRequest] Missing roomId — cannot send request.');
    if (typeof toastNotification === 'function') toastNotification('⛔ No live stream found. Try refreshing.');
    return;
  }

  // ── Duplicate-tap guard ──
  if (btn.dataset.reqPending === 'true') {
    // REQ-FIX-001: tapping "Waiting for Host…" cancels the request.
    if (_S.viewReq && _S.viewReq.state === 'waiting') {
      await _viewerWithdrawRequest('cancelled');
      if (typeof toastNotification === 'function') toastNotification('Request cancelled.');
    } else if (typeof toastNotification === 'function') toastNotification('⏳ Your request is already pending…');
    return;
  }

  // ── Firestore availability guard ──
  const fs = window._snxFirestore;
  if (!fs || !fs.db || !fs.setDoc || !fs.doc || !fs.serverTimestamp || !fs.onSnapshot || !fs.deleteDoc) {
    console.error('[BoxRequest] window._snxFirestore not available — cannot write request.');
    if (typeof toastNotification === 'function') toastNotification('⛔ Service unavailable. Please refresh.');
    return;
  }

  // ── Resolve hostId from RTDB room ──
  let hostId = null;
  try {
    const roomSnap = await get(ref(db, 'liveRooms/' + roomId));
    if (roomSnap.exists()) hostId = roomSnap.val().hostId || null;
  } catch (e) {
    console.error('[BoxRequest] Could not read liveRoom to get hostId:', e.code, e.message);
    if (typeof toastNotification === 'function') toastNotification('⛔ Connection error. Please try again.');
    return;
  }
  if (!hostId) {
    console.warn('[BoxRequest] Missing hostId in liveRoom — cannot send request. roomId:', roomId);
    if (typeof toastNotification === 'function') toastNotification('⛔ Could not find stream host. Try refreshing.');
    return;
  }

  const ud          = _userData();
  const viewerName  = ud.displayName || ud.username || user.email?.split('@')[0] || 'Guest';
  const viewerAvatar = ud.profileImage || ud.photoURL || ud.avatar || '';
  const requestId   = roomId + '_' + user.uid;

  console.log('[BoxRequest] Sending request — roomId:', roomId, 'hostId:', hostId, 'viewerId:', user.uid, 'requestId:', requestId);

  // ── Mark button as pending immediately ──
  btn.dataset.reqPending = 'true';
  btn.textContent = '⏳ Requesting…';
  btn.disabled = true;

  // REQ-FIX-001: a request from earlier (host never answered, the viewer left
  // and came back, the app restarted) blocked every new one — the rules let
  // only the host change an existing request, so the new write was refused
  // as "Permission denied". The viewer may delete their own request, so
  // clear any old one first. (Fails harmlessly when there is none.)
  try { await fs.deleteDoc(fs.doc(fs.db, 'boxRequests', requestId)); } catch (_) {}
  try { await remove(ref(db, 'guestRequests/' + roomId + '/' + user.uid)); } catch (_) {}

  // ── Write to Firestore boxRequests (primary — host notification) ──
  try {
    await fs.setDoc(fs.doc(fs.db, 'boxRequests', requestId), {
      liveId:             roomId,
      hostId,
      viewerId:           user.uid,
      viewerName,
      viewerProfileImage: viewerAvatar,
      status:             'pending',
      createdAt:          fs.serverTimestamp(),
    });
    console.log('[BoxRequest] Firestore boxRequest written — requestId:', requestId);
  } catch (e) {
    console.error('[BoxRequest] Firestore write failed:', e.code, e.message);
    btn.dataset.reqPending = '';
    btn.textContent = '🎙 Request to Join';
    btn.disabled = false;
    if (e.code === 'permission-denied') {
      if (typeof toastNotification === 'function') toastNotification('⛔ Permission denied — please sign in.');
    } else {
      if (typeof toastNotification === 'function') toastNotification('❌ Request failed. Try again.');
    }
    return;
  }

  // ── Write to RTDB guestRequests (secondary — real-time backup) ──
  try {
    await set(ref(db, 'guestRequests/' + roomId + '/' + user.uid), {
      uid:       user.uid,
      name:      viewerName,
      avatar:    viewerAvatar,
      requestId,
      status:    'pending',
      ts:        Date.now(),
    });
    console.log('[BoxRequest] RTDB guestRequest written');
  } catch (e) {
    console.error('[BoxRequest] RTDB write failed (non-fatal):', e.code, e.message);
    // Non-fatal — Firestore is the source of truth
  }

  // ── Update button to WAITING state ──
  btn.textContent = '⏳ Waiting for Host… (tap to cancel)';
  btn.disabled = false;                   // REQ-FIX-001: tappable, to cancel
  if (typeof toastNotification === 'function') toastNotification('📺 Request sent to host!');
  // REQ-FIX-001: remembered so it can be cancelled, timed out, or withdrawn
  // when the viewer leaves. No answer within 2 minutes → withdrawn.
  if (_S.viewReq && _S.viewReq.timer) clearTimeout(_S.viewReq.timer);
  _S.viewReq = { roomId, requestId, uid: user.uid, btn, state: 'waiting', timer: setTimeout(async () => {
    if (!_S.viewReq || _S.viewReq.requestId !== requestId || _S.viewReq.state !== 'waiting') return;
    await _viewerWithdrawRequest('timeout');
    if (typeof toastNotification === 'function') toastNotification('⌛ The host didn\'t answer. You can ask again.');
  }, Number(window.__snxReqWaitMs) || _REQ_WAIT_MS) };

  // ── Watch Firestore boxRequest status for host response ──
  if (_S.viewReqUnsub) { try { _S.viewReqUnsub(); } catch (_) {} _S.viewReqUnsub = null; }

  const reqDocRef = fs.doc(fs.db, 'boxRequests', requestId);

  // GUESTBOX-001: one handler for the host's answer, fed by Firestore and by
  // the RTDB copy (so a Firestore listener failure no longer leaves the
  // viewer waiting forever). Each answer is acted on once.
  let answered = false;
  const unsubs = [];
  const stopWatching = () => { unsubs.splice(0).forEach(fn => { try { fn(); } catch (_) {} }); };
  const resetBtn = () => { btn.dataset.reqPending = ''; btn.textContent = '🎙 Request to Join'; btn.disabled = false; };
  async function onStatus(status, source) {
    if (answered || !status || status === 'pending') return;
    answered = true;
    stopWatching();
    if (_S.viewReq && _S.viewReq.requestId === requestId) {   // REQ-FIX-001
      if (_S.viewReq.timer) clearTimeout(_S.viewReq.timer);
      _S.viewReq.state = status === 'accepted' ? 'accepted' : 'done';
    }
    console.log('[BoxRequest] Viewer status update:', status, '(' + source + ')');
    if (status === 'accepted') {
      btn.textContent = '✅ Request Accepted!';
      btn.disabled = true;
      if (typeof toastNotification === 'function') toastNotification('✅ Your request was accepted!');
      console.log('[SNX-GUEST] accepted — starting guest media + signaling');
      _guestJoinAsViewer(roomId, db, btn);
      return;
    }
    resetBtn();
    if (typeof toastNotification === 'function') {
      toastNotification(status === 'full'
        ? '⚠️ All 4 guest boxes are full right now. Try again later.'
        : '❌ Your request was declined.');
    }
    try { await fs.deleteDoc(reqDocRef); } catch (_) {}
    try { await remove(ref(db, 'guestRequests/' + roomId + '/' + user.uid)); } catch (_) {}
  }

  unsubs.push(fs.onSnapshot(reqDocRef, snap => {
    if (snap.exists()) onStatus(snap.data().status, 'firestore');
  }, err => {
    console.error('[BoxRequest] Status snapshot error:', err.code, err.message, '— still watching the RTDB copy');
  }));
  unsubs.push(onValue(ref(db, 'guestRequests/' + roomId + '/' + user.uid + '/status'), snap => {
    if (snap.exists()) onStatus(snap.val(), 'rtdb');
  }, () => {}));
  _S.viewReqUnsub = stopWatching;
}

/* ═══════════════════════════════════════════════════════════
   HOST: Request listener — watches for pending viewer requests
   ═══════════════════════════════════════════════════════════ */
// REQ-FIX-001: remove a request card (request withdrawn, or the viewer left).
function _hostDropRequestCard(uid) {
  if (_S.hostShownReqs) _S.hostShownReqs.delete(uid);
  const q = _el('snxLiveReqQueue');
  const card = q && q.querySelector('.snx-req-card[data-uid="' + (window.CSS && CSS.escape ? CSS.escape(uid) : uid) + '"]');
  if (card) card.remove();
}
// REQ-FIX-001: requests from viewers who are no longer watching (their app
// closed without withdrawing) are cleared by the host, so the card goes away
// and that viewer can ask again later. Viewers get 15 s of grace.
const _hostReqAbsentSince = new Map();
function _hostPruneRequests(roomId, db, pres) {
  if (!_S.hostShownReqs || !_S.hostShownReqs.size) { _hostReqAbsentSince.clear(); return; }
  const watching = new Set(_vlUids(pres));
  const now = Date.now();
  for (const uid of [..._S.hostShownReqs]) {
    if (watching.has(uid)) { _hostReqAbsentSince.delete(uid); continue; }
    if (!_hostReqAbsentSince.has(uid)) {
      _hostReqAbsentSince.set(uid, now);
      setTimeout(() => _hostPruneRequests(roomId, db, _vl.pres), 15500);
      continue;
    }
    if (now - _hostReqAbsentSince.get(uid) < 15000) continue;
    _hostReqAbsentSince.delete(uid);
    _hostDropRequestCard(uid);
    const fs = window._snxFirestore;
    if (fs && fs.deleteDoc && fs.doc && fs.db) fs.deleteDoc(fs.doc(fs.db, 'boxRequests', roomId + '_' + uid)).catch(() => {});
    remove(ref(db, 'guestRequests/' + roomId + '/' + uid)).catch(() => {});
    console.log('[BoxRequest] viewer left — request cleared:', uid);
  }
}

function _startHostRequestListener(roomId, hostUid, db) {
  // Stop any previous listener
  if (_S.hostReqUnsub) { try { _S.hostReqUnsub(); } catch (_) {} _S.hostReqUnsub = null; }
  _S.hostShownReqs = new Set();

  const fs = window._snxFirestore;

  // ── Primary: Firestore boxRequests listener ──
  if (fs && fs.db && fs.query && fs.collection && fs.where && fs.onSnapshot) {
    const fsQuery = fs.query(
      fs.collection(fs.db, 'boxRequests'),
      fs.where('liveId', '==', roomId),
      fs.where('hostId', '==', hostUid),
      fs.where('status', '==', 'pending')
    );

    const fsUnsub = fs.onSnapshot(fsQuery, snap => {
      snap.docChanges().forEach(change => {
        if (change.type === 'removed') {        // REQ-FIX-001: withdrawn / answered
          const gone = (change.doc.data() || {}).viewerId;
          if (gone) _hostDropRequestCard(gone);
          return;
        }
        if (change.type !== 'added') return;
        const d = change.doc.data();
        const viewerUid = d.viewerId;
        if (!viewerUid) return;
        if (_S.hostShownReqs && _S.hostShownReqs.has(viewerUid)) return;
        if (_S.hostShownReqs) _S.hostShownReqs.add(viewerUid);

        console.log('[BoxRequest] Host received request from:', viewerUid, 'name:', d.viewerName);

        const reqId = change.doc.id;

        window.snxBoxManager.showRequestCard(
          viewerUid,
          d.viewerName || 'Guest',
          d.viewerProfileImage || '',
          /* onAccept */ async (uid) => {
            console.log('[BoxRequest] Host accepting:', uid);
            if (_S.hostShownReqs) _S.hostShownReqs.delete(uid);
            // GUESTBOX-001: slot reserved first; 'full' when all four are in use
            await _hostHandleAccept(uid, { name: d.viewerName || 'Guest', avatar: d.viewerProfileImage || '' }, roomId, db, reqId);
          },
          /* onDecline */ async (uid) => {
            console.log('[BoxRequest] Host declining:', uid);
            if (_S.hostShownReqs) _S.hostShownReqs.delete(uid);
            await _hostAnswerRequest(uid, roomId, db, reqId, 'declined');
          }
        );
      });
    }, err => {
      console.error('[BoxRequest] Host Firestore listener error:', err.code, err.message, '— switching to RTDB requests');
      if (_S.hostRoomId === roomId) _startRtdbRequestListener();
    });

    _S.hostReqUnsub = () => {
      try { fsUnsub(); } catch (_) {}
      if (_S.hostShownReqs) _S.hostShownReqs.clear();
    };
    console.log('[BoxRequest] Host request listener started (Firestore) — roomId:', roomId);

  } else {
    _startRtdbRequestListener();
  }

  // GUESTBOX-001: the RTDB copy of requests, used when Firestore is missing
  // or its listener fails (previously a Firestore error stopped requests
  // from reaching the host without any fallback).
  function _startRtdbRequestListener() {
    if (_S.hostReqUnsub) { try { _S.hostReqUnsub(); } catch (_) {} _S.hostReqUnsub = null; }
    _S.hostShownReqs = _S.hostShownReqs || new Set();
    // ── Fallback: RTDB guestRequests ──
    console.warn('[BoxRequest] Firestore unavailable — using RTDB fallback for host request listener');
    const rtdbReqRef = ref(db, 'guestRequests/' + roomId);
    const rtdbCb = onValue(rtdbReqRef, snap => {
      // REQ-FIX-001: drop cards whose request was withdrawn
      const pendingNow = new Set();
      if (snap.exists()) snap.forEach(c => { const r = c.val(); if (r && r.status === 'pending' && r.uid) pendingNow.add(r.uid); });
      for (const uid of [...(_S.hostShownReqs || [])]) if (!pendingNow.has(uid)) _hostDropRequestCard(uid);
      if (!snap.exists()) return;
      snap.forEach(child => {
        const req = child.val();
        if (!req || req.status !== 'pending') return;
        const viewerUid = req.uid;
        if (!viewerUid) return;
        if (_S.hostShownReqs && _S.hostShownReqs.has(viewerUid)) return;
        if (_S.hostShownReqs) _S.hostShownReqs.add(viewerUid);

        console.log('[BoxRequest] Host received RTDB request from:', viewerUid, 'name:', req.name);
        const reqId = req.requestId || (roomId + '_' + viewerUid);

        window.snxBoxManager.showRequestCard(
          viewerUid,
          req.name || 'Guest',
          req.avatar || '',
          async (uid) => {
            if (_S.hostShownReqs) _S.hostShownReqs.delete(uid);
            console.log('[SNX-HOST-GUEST] accept (RTDB fallback) — uid:', uid);
            await _hostHandleAccept(uid, { name: req.name || 'Guest', avatar: req.avatar || '' }, roomId, db, reqId);
          },
          async (uid) => {
            if (_S.hostShownReqs) _S.hostShownReqs.delete(uid);
            await _hostAnswerRequest(uid, roomId, db, reqId, 'declined');
          }
        );
      });
    });

    _S.hostReqUnsub = () => {
      try { rtdbCb(); } catch (_) {}   // onValue() returns its own unsubscribe
      if (_S.hostShownReqs) _S.hostShownReqs.clear();
    };
    console.log('[BoxRequest] Host request listener started (RTDB fallback) — roomId:', roomId);
  }
}

// ══════════════════════════════════════════════════════════
// PUBLIC API  window.snxBoxManager
// ══════════════════════════════════════════════════════════
window.snxBoxManager = {

  /**
   * Add a guest box in CONNECTING state.
   * Stream is attached later via setGuestStream() once WebRTC tracks arrive.
   * @param {string} uid
   * @param {string} name
   * @param {string} [avatarUrl]  — optional avatar URL for camera-off placeholder
   */
  addGuest(uid, name, avatarUrl) {
    if (!uid) return;
    const guests = [..._boxState.values()].filter(b => b.role === 'guest');
    if (guests.length >= MAX_GUEST_BOXES) {
      console.warn('[SNX-BOXES] Cannot add guest — MAX_GUEST_BOXES (' + MAX_GUEST_BOXES + ') reached.');
      return;
    }
    if (_boxState.has(uid)) return;
    const grid = _ensureBoxGrid();
    if (!grid) return;

    const box = _buildBox(uid, name || 'Guest', 'guest');
    grid.appendChild(box.el);
    _boxState.set(uid, box);

    _recalcLayout();
    _log('Box added uid=' + uid + ' total=' + _boxState.size);
  },

  /** Attach a MediaStream to an existing guest box once WebRTC track arrives. */
  setGuestStream(uid, stream) {
    const box = _boxState.get(uid);
    if (!box || !stream) {
      console.error('[DIAG-31] setGuestStream — box or stream missing uid:', uid,
        'box:', !!box, 'stream:', !!stream);
      return;
    }
    // ── DIAG STEP 31 — VIDEO srcObject ASSIGNED ──
    console.log('[DIAG-31] VIDEO srcObject ASSIGNED — uid:', uid,
      'stream.id:', stream.id,
      'tracks:', stream.getTracks().map(t => t.kind + ':' + t.readyState).join(', '),
      'autoplay:', box.videoEl.autoplay,
      'playsInline:', box.videoEl.playsInline,
      'muted:', box.videoEl.muted);
    box.videoEl.srcObject = stream;
    // ── DIAG STEP 32 — VIDEO play() ──
    box.videoEl.play().then(() => {
      console.log('[DIAG-32] VIDEO play() SUCCESS — uid:', uid);
    }).catch(err => {
      console.error('[DIAG-32] VIDEO play() FAILED — uid:', uid, err.name, err.message);
    });
    _setBxState(uid, 'ready');
    _log('Box stream ready uid=' + uid);
  },

  /** Update guest box visual state: 'connecting' | 'ready' | 'disconnected' | 'failed' */
  setGuestState(uid, state) {
    _setBxState(uid, state);
    if (state === 'disconnected') {
      // Auto-remove after brief visible "Connection lost" period
      setTimeout(() => {
        if (_boxState.has(uid)) window.snxBoxManager.removeGuest(uid);
      }, 2000);
    }
    // 'failed' state: keep box visible with CONNECTION FAILED text.
    // Host can remove manually via the ✕ button.
    // Do NOT auto-remove so the host can see which connection failed.
  },

  /** Remove a guest box and collapse the layout. */
  removeGuest(uid) {
    const box = _boxState.get(uid);
    if (!box) return;
    box.el.style.opacity  = '0';
    box.el.style.transform = 'scale(0.88)';
    setTimeout(() => { if (box.el.parentNode) box.el.parentNode.removeChild(box.el); }, 280);
    _boxState.delete(uid);
    // If this was the focused participant, revert focus to host
    if (_focusedUid === uid) _focusedUid = null;
    _recalcLayout();
    _log('Box removed uid=' + uid + ' remaining=' + _boxState.size);
  },

  /** Sync host cam-off overlay with existing cam button state. */
  setHostCamState(camOn) {
    const box = _boxState.get('_host_');
    if (!box) return;
    const camOff = box.el.querySelector('.snx-box-cam-off');
    if (camOff) camOff.classList.toggle('show', !camOn);
  },

  /** Show/hide the viewer "Request to Join" button. */
  showRequestBtn(visible) {
    const btn = _el('snxLiveRequestBtn');
    if (btn) btn.style.display = visible ? '' : 'none';
  },

  /**
   * Show a host request notification card.
   * onAccept / onDecline are optional; without them the buttons stub-warn.
   */
  showRequestCard(uid, name, avatar, onAccept, onDecline) {
    const queue = _el('snxLiveReqQueue');
    if (!queue) return;
    if (queue.querySelector('[data-uid="' + uid + '"]')) return;

    const card = document.createElement('div');
    card.className = 'snx-req-card';
    card.dataset.uid = uid;

    const avatarEl = document.createElement('div');
    avatarEl.className = 'snx-req-avatar';
    if (avatar) {
      avatarEl.style.backgroundImage = 'url(' + _esc(avatar) + ')';
    } else {
      avatarEl.textContent = (name || '?')[0].toUpperCase();
    }

    const info = document.createElement('div');
    info.className = 'snx-req-info';
    info.innerHTML =
      '<div class="snx-req-name">' + _esc(name || 'Guest') + '</div>' +
      '<div class="snx-req-sub">wants to join</div>';

    const actions = document.createElement('div');
    actions.className = 'snx-req-actions';

    const acceptBtn = document.createElement('button');
    acceptBtn.className = 'snx-req-accept';
    acceptBtn.textContent = 'Accept';
    acceptBtn.addEventListener('click', () => {
      card.remove();
      if (typeof onAccept === 'function') onAccept(uid);
      else {
        // ── EXISTING BACKEND SUPPORT REQUIRED ──
        console.warn('[SNX-BOXES] Accept — guest backend not available.');
        if (typeof toastNotification === 'function') toastNotification('⚡ Guest accept backend coming soon.');
      }
    });

    const declineBtn = document.createElement('button');
    declineBtn.className = 'snx-req-decline';
    declineBtn.textContent = 'Decline';
    declineBtn.addEventListener('click', () => {
      card.remove();
      if (typeof onDecline === 'function') onDecline(uid);
      else { console.warn('[SNX-BOXES] Decline — guest backend not available.'); }
    });

    actions.appendChild(acceptBtn);
    actions.appendChild(declineBtn);
    card.appendChild(avatarEl);
    card.appendChild(info);
    card.appendChild(actions);
    queue.appendChild(card);

    setTimeout(() => {
      if (card.parentNode) {
        card.remove();
        if (typeof onDecline === 'function') onDecline(uid);
      }
    }, 30000);
  },

  /** Remove a request card by uid. */
  dismissRequestCard(uid) {
    const queue = _el('snxLiveReqQueue');
    if (!queue) return;
    const card = queue.querySelector('[data-uid="' + uid + '"]');
    if (card) card.remove();
  },

  /**
   * Switch the live layout. Host-only.
   * layoutKey: 'auto' | 'spotlight' | 'grid' | 'guestrow' | 'focus'
   * No WebRTC restart, no page reload.
   */
  setLayout(layoutKey) {
    if (!_LAYOUTS.includes(layoutKey)) return;
    _currentLayout = layoutKey;
    // When entering focus mode default focus to host
    if (layoutKey === 'focus' && !_focusedUid) _focusedUid = '_host_';
    _recalcLayout();
    _syncLayoutPanel(layoutKey);
    _log('Layout → ' + layoutKey);
  },

  /**
   * Set the focused participant in Focus Mode.
   * Call with a uid from _boxState (including '_host_').
   */
  setFocus(uid) {
    if (!_boxState.has(uid)) return;
    _focusedUid = uid;
    _applyFocusClass();
    _log('Focus → ' + uid);
  },

  /** Expose current layout for diagnostics. */
  getLayout() { return _currentLayout; },

  /** Expose focused uid for diagnostics. */
  getFocusedUid() { return _focusedUid; },
};

// ── Keep the host box mic badge in sync with the host mic button (GUESTBOX-001) ──
document.addEventListener('click', (e) => {
  if (!e.target || e.target.id !== 'snxLiveHostMicBtn') return;
  setTimeout(() => {   // after the button's own handler has toggled it
    const b = _boxState.get('_host_');
    const m = b && b.el.querySelector('.snx-box-mic-off');
    if (m) m.classList.toggle('show', e.target.classList.contains('off'));
  }, 0);
}, true);

// ── Patch cam button to keep host box cam overlay in sync ──
(function _watchHostCamBtn() {
  document.addEventListener('click', (e) => {
    if (!e.target || e.target.id !== 'snxLiveHostCamBtn') return;
    // setTimeout, not a microtask: this capture listener runs BEFORE the
    // button's own click handler, so a microtask read the old state.
    setTimeout(() => {
      const camOn = !e.target.classList.contains('off');
      window.snxBoxManager.setHostCamState(camOn);
    }, 0);
  }, true);
})();

/* ══════════════════════════════════════════════════════════
   GUEST MODE HOOK
════════════════════════════════════════════════════════════ */
function _hookGoLive() {
  if (window._snxGuestGoLiveHooked) return;
  const orig = window.snxLiveOpenGoLive;
  if (!orig) return;
  window._snxGuestGoLiveHooked = true;
  window.snxLiveOpenGoLive = function() {
    if (typeof window._isAuthUser === 'function' && !window._isAuthUser() && window.snxIsGuest && window.snxIsGuest()) {
      if (typeof window.snxJoinOpen === 'function') window.snxJoinOpen();
      return;
    }
    return orig.apply(this, arguments);
  };
}
window._hookGoLive = _hookGoLive;

/* ══════════════════════════════════════════════════════════
   GUEST BOX WEBRTC ENGINE  (SNX-GUEST-001)

   Architecture:
     HOST side  — _hostAcceptGuest(), _hostCleanupGuest(), _hostCleanupAllGuests()
     VIEWER side — _guestJoinAsViewer(), _guestViewerCleanup()

   Signaling path (SEPARATE from liveSignaling):
     guestSignaling/{roomId}/{guestUid}/offer
     guestSignaling/{roomId}/{guestUid}/answer
     guestSignaling/{roomId}/{guestUid}/hostCandidates/{key}
     guestSignaling/{roomId}/{guestUid}/guestCandidates/{key}

   State:
     _guestPeers              Map<uid, { pc, sigUnsub, name, avatar }>
     _guestViewerPc           RTCPeerConnection|null   (viewer-side guest PC)
     _guestViewerStream       MediaStream|null          (viewer local cam/mic)
     _guestViewerSigUnsub     Function|null             (viewer host-ICE listener)
     _guestViewerReconnTimer  number|null               (reconnect timer)
════════════════════════════════════════════════════════════ */

/* ── Guest state (module-level) ── */
const _guestPeers = new Map();    // host side: uid → { pc, sigUnsub, name, avatar }

let _guestViewerPc           = null;   // viewer side: their RTCPeerConnection
let _guestViewerStream       = null;   // viewer side: camera/mic MediaStream
let _guestViewerSigUnsub     = null;   // viewer side: host ICE listener
let _guestViewerReconnTimer  = null;   // viewer side: reconnect/cleanup timer
let _guestViewerRoomId       = null;   // viewer side: roomId for cleanup
let _guestViewerUid          = null;   // viewer side: own uid for cleanup

// Guest stage state (viewer who was accepted as a guest)
let _guestStageActive        = false;  // true when guest multi-box stage is open
let _guestStageSpeakerTimer  = null;   // active-speaker polling timer
let _guestStageHostStream    = null;   // remote stream from host (received on guest's viewPc)

const _MAX_GUEST_PEERS = MAX_GUEST_BOXES;  // host: max simultaneous guest connections (4)

/* ── [GUESTBOX-001] Guest slots ─────────────────────────────────────────────
   The host owns four slots. A slot is reserved the moment the host taps
   Accept — before any network call — so two quick accepts can never exceed
   four. Each slot is published to liveRooms/{roomId}/guests/{0-3}; only the
   host can write there (database rules), the rules allow only slots 0-3,
   and the worker reads it to decide who may publish on the media server.
   Viewers read it to draw guest boxes.
     { uid, name, avatar, stream, mic, cam, state: connecting|live|reconnecting } */
const _hostSlots = [null, null, null, null];
const _GUEST_RECONNECT_GRACE_MS = 20000;   // a dropped guest keeps their slot this long
const _GUEST_MAX_REJOINS        = 3;
const _GUEST_FWD_MAX_BITRATE    = 350000;  // per forwarded guest video, bits/s

function _hostSlotOf(uid)  { return _hostSlots.findIndex(x => x && x.uid === uid); }
function _hostFreeSlot()   { return _hostSlots.findIndex(x => !x); }
function _hostSlotCount()  { return _hostSlots.filter(Boolean).length; }

// Publish one slot to the room (or remove it when empty).
function _hostWriteSlot(slot) {
  const db = _db(), roomId = _S.hostRoomId;
  if (!db || !roomId || slot < 0) return Promise.resolve();
  const x = _hostSlots[slot];
  const r = ref(db, 'liveRooms/' + roomId + '/guests/' + slot);
  if (!x) return remove(r).catch(() => {});
  return set(r, {
    uid: x.uid, name: String(x.name || 'Guest').slice(0, 60), avatar: String(x.avatar || '').slice(0, 500),
    mic: x.mic !== false, cam: x.cam !== false, state: x.state || 'connecting', at: Date.now(),
  }).catch(e => console.warn('[SNX-GUESTBOX] slot write failed:', e && e.message));
}

// Send a guest's media (or nothing) to every viewer through that slot's
// pre-made senders. No renegotiation: replaceTrack only.
function _hostForwardSlot(slot) {
  const x = _hostSlots[slot];
  const st = x && x.stream;
  const v = st ? (st.getVideoTracks().find(t => t.readyState !== 'ended') || null) : null;
  const a = st ? (st.getAudioTracks().find(t => t.readyState !== 'ended') || null) : null;
  Object.values(_S.hostPeers || {}).forEach(pc => _hostApplySlotToPc(pc, slot, v, a));
}
function _hostApplySlotToPc(pc, slot, v, a) {
  const tx = pc && pc._snxSlots && pc._snxSlots[slot];
  if (!tx) return;
  try { if (tx.tv.sender.track !== v) tx.tv.sender.replaceTrack(v).catch(() => {}); } catch (_) {}
  try { if (tx.ta.sender.track !== a) tx.ta.sender.replaceTrack(a).catch(() => {}); } catch (_) {}
  if (v) {
    try {
      const prm = tx.tv.sender.getParameters();
      if (prm && prm.encodings && prm.encodings.length && prm.encodings[0].maxBitrate !== _GUEST_FWD_MAX_BITRATE) {
        prm.encodings[0].maxBitrate = _GUEST_FWD_MAX_BITRATE;
        tx.tv.sender.setParameters(prm).catch(() => {});
      }
    } catch (_) {}
  }
}
// Add the four guest slots to a new viewer connection (before createOffer).
function _hostAddSlotTransceivers(pc) {
  pc._snxSlots = [];
  for (let i = 0; i < MAX_GUEST_BOXES; i++) {
    const ms = new MediaStream();   // one stream per slot keeps its audio and video in sync
    const tv = pc.addTransceiver('video', { direction: 'sendonly', streams: [ms] });
    const ta = pc.addTransceiver('audio', { direction: 'sendonly', streams: [ms] });
    pc._snxSlots.push({ tv, ta });
  }
}
function _hostSlotMids(pc) {
  const m = {};
  (pc._snxSlots || []).forEach((tx, i) => {
    if (tx.tv.mid != null) m[tx.tv.mid] = i;
    if (tx.ta.mid != null) m[tx.ta.mid] = i;
  });
  return m;
}
function _hostApplyAllSlotsToPc(pc) {
  for (let i = 0; i < MAX_GUEST_BOXES; i++) {
    const x = _hostSlots[i], st = x && x.stream;
    _hostApplySlotToPc(pc, i,
      st ? (st.getVideoTracks()[0] || null) : null,
      st ? (st.getAudioTracks()[0] || null) : null);
  }
}

// Update a guest's mic / camera indicators (host stage) and publish them.
function _hostSetGuestMedia(uid, mic, cam) {
  const slot = _hostSlotOf(uid);
  if (slot < 0) return;
  const x = _hostSlots[slot];
  mic = mic !== false; cam = cam !== false;
  _setBoxMedia(uid, mic, cam);
  if (x.mic === mic && x.cam === cam) return;
  x.mic = mic; x.cam = cam;
  _hostWriteSlot(slot);
}
function _hostSetGuestSlotState(uid, state) {
  const slot = _hostSlotOf(uid);
  if (slot < 0 || _hostSlots[slot].state === state) return;
  _hostSlots[slot].state = state;
  _hostWriteSlot(slot);
}

// Write a host decision to the request (Firestore + RTDB backup).
async function _hostAnswerRequest(uid, roomId, db, reqId, status) {
  const fs = window._snxFirestore;
  if (fs && fs.updateDoc && fs.doc && fs.db) {
    try { await fs.updateDoc(fs.doc(fs.db, 'boxRequests', reqId), { status }); }
    catch (e) { console.warn('[BoxRequest] could not set', status, e.code || e.message); }
  }
  try { await update(ref(db, 'guestRequests/' + roomId + '/' + uid), { status }); } catch (_) {}
  if (status !== 'accepted') {
    setTimeout(async () => {
      try { await remove(ref(db, 'guestRequests/' + roomId + '/' + uid)); } catch (_) {}
      if (fs && fs.deleteDoc) { try { await fs.deleteDoc(fs.doc(fs.db, 'boxRequests', reqId)); } catch (_) {} }
    }, 5000);
  }
}

// Host tapped Accept. Reserve a slot first (synchronously), publish it,
// then tell the guest, then start the connection. Never more than four.
async function _hostHandleAccept(uid, info, roomId, db, reqId) {
  if (!uid || !roomId || !db) return;
  if (_hostSlotOf(uid) >= 0 || _guestPeers.has(uid)) {
    console.warn('[SNX-GUESTBOX] already on stage:', uid);
    return;
  }
  const slot = _hostFreeSlot();
  if (slot < 0) {
    if (typeof toastNotification === 'function') toastNotification('⚠️ All 4 guest boxes are in use — remove a guest first.');
    await _hostAnswerRequest(uid, roomId, db, reqId, 'full');
    return;
  }
  _hostSlots[slot] = { uid, name: info.name || 'Guest', avatar: info.avatar || '', stream: null, mic: true, cam: true, state: 'connecting' };
  await _hostWriteSlot(slot);                       // approval recorded where the server can check it
  await _hostAnswerRequest(uid, roomId, db, reqId, 'accepted');
  _hostAcceptGuest(uid, info, roomId, db);
}

/* ──────────────────────────────────────────────────────────
   HOST SIDE
────────────────────────────────────────────────────────── */

/**
 * Called when host presses Accept on a guest request.
 * Creates an isolated RTCPeerConnection for this guest,
 * writes the offer to guestSignaling, and listens for answer + ICE.
 */
async function _hostAcceptGuest(guestUid, req, roomId, db) {
  if (!roomId || !guestUid || !db) return;
  req = req || {};

  // GUESTBOX-001: a slot must already be reserved by _hostHandleAccept.
  // (Callers that skipped it get one here, or nothing when all four are taken.)
  if (_hostSlotOf(guestUid) < 0) {
    const free = _hostFreeSlot();
    if (free < 0) {
      console.warn('[SNX-HOST-GUEST] ALL GUEST BOXES ARE IN USE — max', _MAX_GUEST_PEERS, 'guests');
      if (typeof toastNotification === 'function') toastNotification('⚠️ All guest boxes are in use.');
      return;
    }
    _hostSlots[free] = { uid: guestUid, name: req.name || 'Guest', avatar: req.avatar || '', stream: null, mic: true, cam: true, state: 'connecting' };
    _hostWriteSlot(free);
  }

  // ── Guard against duplicate ──
  if (_guestPeers.has(guestUid)) {
    console.warn('[SNX-HOST-GUEST] Already have peer for guestUid:', guestUid);
    return;
  }

  console.log('[DIAG-1] HOST ACCEPTS — roomId:', roomId, 'guestUid:', guestUid);
  window.snxBoxManager.addGuest(guestUid, req.name || 'Guest', req.avatar || '');

  // Clean up the Firestore request doc shortly after acceptance
  const fs = window._snxFirestore;
  const reqId = roomId + '_' + guestUid;
  if (fs && fs.deleteDoc && fs.doc && fs.db) {
    setTimeout(async () => {
      try { await fs.deleteDoc(fs.doc(fs.db, 'boxRequests', reqId)); } catch (_) {}
    }, 3000);
  }

  // ── SFU path: guest connects directly to the media server ───────────────
  // The worker only gives the guest a publishing token because their uid is
  // in liveRooms/{roomId}/guests (written by _hostHandleAccept).
  if (_sfuAvailable() && _S.hostSfuToken && _sfuOnLiveKit()) {
    console.log('[SFU] hostAcceptGuest — guest joins on LiveKit:', guestUid);
    _hostStartGuestLk(guestUid, req, roomId, db);   // LIVEKIT-001
    return;
  }

  _hostStartGuestPeer(guestUid, req, roomId, db);
}

/**
 * One P2P connection attempt with a guest (first join or a rejoin).
 * The slot and the box stay; only the RTCPeerConnection is replaced.
 */
async function _hostStartGuestPeer(guestUid, req, roomId, db) {
  const sigRef = ref(db, 'guestSignaling/' + roomId + '/' + guestUid);
  const prev   = _guestPeers.get(guestUid);
  if (prev) _hostClosePeerOnly(prev);

  const pc = new RTCPeerConnection(_buildIceConfig());
  // Registered immediately (synchronously) so timers, cleanup and the
  // duplicate guard always see it — previously it was stored only after
  // several awaits, so a fast failure could leave the guest half-connected.
  const peer = {
    pc, sigUnsub: null, connectTimer: null, graceTimer: null,
    name: req.name, avatar: req.avatar,
    rejoins: prev ? prev.rejoins : 0,
    rejoinSeen: prev ? prev.rejoinSeen : null,
    answered: false,
  };
  _guestPeers.set(guestUid, peer);
  const current = () => _guestPeers.get(guestUid) === peer;

  console.log('[DIAG-7] HOST GUEST PEER CREATED — roomId:', roomId, 'guestUid:', guestUid, 'attempt:', peer.rejoins + 1);

  // Receive-only: the host does not send its camera on this connection.
  pc.addTransceiver('video', { direction: 'recvonly' });
  pc.addTransceiver('audio', { direction: 'recvonly' });

  // ── CONNECTING timeout — 35 s ──
  peer.connectTimer = setTimeout(() => {
    peer.connectTimer = null;
    if (current() && pc.connectionState !== 'connected') {
      console.error('[DIAG] HOST CONNECTING TIMEOUT — guestUid:', guestUid, 'state:', pc.connectionState);
      window.snxBoxManager.setGuestState(guestUid, 'failed');
      _hostCleanupGuest(guestUid, roomId, db, 'failed');
    }
  }, 35000);

  // ── ICE candidates — queued until the offer is written ──
  const pendingHostCands = [];
  let offerWritten = false;
  pc.onicecandidate = async ({ candidate }) => {
    if (!candidate || !current()) return;
    if (!offerWritten) { pendingHostCands.push(candidate.toJSON()); return; }
    try { await set(push(ref(db, 'guestSignaling/' + roomId + '/' + guestUid + '/hostCandidates')), candidate.toJSON()); }
    catch (e) { console.error('[DIAG-18] HOST ICE WRITE ERROR — guestUid:', guestUid, e.message); }
  };

  // ── Guest media ──
  // One persistent stream per attempt; the box shows it once a live video
  // track exists. Each change is also forwarded to every viewer.
  const remoteStream = new MediaStream();
  let videoReadyTimer = null;
  function _trySetGuestStream() {
    if (!current()) return;
    const slot = _hostSlotOf(guestUid);
    if (slot >= 0) { _hostSlots[slot].stream = remoteStream; _hostForwardSlot(slot); }
    const videoTracks = remoteStream.getVideoTracks().filter(t => t.readyState !== 'ended');
    if (!videoTracks.length) return;     // audio only so far — stay "connecting"
    window.snxBoxManager.setGuestStream(guestUid, remoteStream);
    const x = slot >= 0 ? _hostSlots[slot] : null;
    if (x) _setBoxMedia(guestUid, x.mic, x.cam);
  }
  pc.ontrack = (e) => {
    const track = e.track;
    if (remoteStream.getTracks().some(t => t.id === track.id)) return;   // duplicate event
    remoteStream.addTrack(track);
    console.log('[DIAG-26] HOST ontrack', track.kind, '— guestUid:', guestUid);
    if (videoReadyTimer) clearTimeout(videoReadyTimer);
    videoReadyTimer = setTimeout(() => { videoReadyTimer = null; _trySetGuestStream(); }, 150);
    if (track.kind === 'video') {
      track.addEventListener('unmute', () => {
        if (videoReadyTimer) clearTimeout(videoReadyTimer);
        videoReadyTimer = setTimeout(() => { videoReadyTimer = null; _trySetGuestStream(); }, 50);
      });
    }
  };

  // ── Connection state: drops get a grace period, not instant removal ──
  function _startGrace(why) {
    if (!current() || peer.graceTimer) return;
    console.log('[SNX-GUESTBOX] guest', guestUid, why, '— keeping slot for', _GUEST_RECONNECT_GRACE_MS / 1000, 's');
    window.snxBoxManager.setGuestState(guestUid, 'reconnecting');
    _hostSetGuestSlotState(guestUid, 'reconnecting');
    peer.graceTimer = setTimeout(() => {
      peer.graceTimer = null;
      if (current() && peer.pc.connectionState !== 'connected') {
        console.log('[SNX-GUESTBOX] guest did not come back — releasing slot:', guestUid);
        window.snxBoxManager.setGuestState(guestUid, 'disconnected');
        _hostCleanupGuest(guestUid, roomId, db, 'removed');
      }
    }, _GUEST_RECONNECT_GRACE_MS);
  }
  pc.onconnectionstatechange = () => {
    if (!current()) return;
    const state = pc.connectionState;
    console.log('[DIAG-24] HOST CONNECTION STATE:', state, '— guestUid:', guestUid);
    if (state === 'connected') {
      if (peer.connectTimer) { clearTimeout(peer.connectTimer); peer.connectTimer = null; }
      if (peer.graceTimer)   { clearTimeout(peer.graceTimer);   peer.graceTimer = null; }
      _hostSetGuestSlotState(guestUid, 'live');
      const box = _boxState.get(guestUid);
      if (box && box.videoEl.srcObject) _setBxState(guestUid, 'ready');
    } else if (state === 'disconnected' || state === 'failed') {
      if (peer.connectTimer) { clearTimeout(peer.connectTimer); peer.connectTimer = null; }
      _startGrace(state);
    } else if (state === 'closed') {
      _startGrace('closed');
    }
  };

  // ── Offer ──
  let offer;
  try {
    offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    const sdp = offer.sdp || '';
    if (!/^m=audio/m.test(sdp) || !/^m=video/m.test(sdp)) throw new Error('offer is missing an audio or video section');
  } catch (e) {
    console.error('[DIAG-8] HOST OFFER CREATION FAILED — guestUid:', guestUid, e.name, e.message);
    if (current()) _hostCleanupGuest(guestUid, roomId, db, 'failed');
    return;
  }
  if (!current()) return;

  // Writing the whole branch also clears any old answer / candidates / rejoin.
  try {
    await set(sigRef, { offer: { type: offer.type, sdp: offer.sdp }, at: Date.now() });
    offerWritten = true;
    console.log('[DIAG-9] HOST OFFER WRITTEN — guestSignaling/' + roomId + '/' + guestUid);
  } catch (e) {
    console.error('[DIAG-9] HOST OFFER WRITE FAILED — guestUid:', guestUid, e.code, e.message);
    if (current()) _hostCleanupGuest(guestUid, roomId, db, 'failed');
    return;
  }
  for (const cand of pendingHostCands.splice(0)) {
    try { await set(push(ref(db, 'guestSignaling/' + roomId + '/' + guestUid + '/hostCandidates')), cand); } catch (_) {}
  }

  // ── Answer, ICE, media state, leave and rejoin from the guest ──
  const appliedGuestCandIds = new Set();
  const pendingGuestCands   = [];
  peer.sigUnsub = onValue(sigRef, async snap => {
    if (!current()) return;
    if (!snap.exists()) {
      // The guest removed their own branch: they left.
      if (peer.answered) { console.log('[SNX-GUESTBOX] guest left (branch removed):', guestUid); _hostCleanupGuest(guestUid, roomId, db, null); }
      return;
    }
    const d = snap.val() || {};

    if (d.left) {
      console.log('[SNX-GUESTBOX] guest left the stage:', guestUid);
      _hostCleanupGuest(guestUid, roomId, db, null);
      return;
    }
    if (d.media && typeof d.media === 'object') _hostSetGuestMedia(guestUid, d.media.mic, d.media.cam);

    // Rejoin: the guest lost the connection and asks for a fresh one.
    if (d.rejoin && d.rejoin !== peer.rejoinSeen && peer.answered) {
      peer.rejoinSeen = d.rejoin;
      if (peer.rejoins >= _GUEST_MAX_REJOINS) {
        console.warn('[SNX-GUESTBOX] too many rejoins — releasing:', guestUid);
        _hostCleanupGuest(guestUid, roomId, db, 'removed');
        return;
      }
      peer.rejoins++;
      console.log('[SNX-GUESTBOX] guest rejoin', peer.rejoins, '—', guestUid);
      if (peer.graceTimer) { clearTimeout(peer.graceTimer); peer.graceTimer = null; }
      window.snxBoxManager.setGuestState(guestUid, 'reconnecting');
      _hostStartGuestPeer(guestUid, req, roomId, db);
      return;
    }

    if (d.answer && !peer.applyingAnswer && pc.remoteDescription === null && pc.signalingState === 'have-local-offer') {
      peer.applyingAnswer = true;   // two quick updates must not apply the same answer twice
      try {
        await pc.setRemoteDescription(new RTCSessionDescription(d.answer));
        peer.answered = true;
        console.log('[DIAG-17] HOST setRemoteDescription SUCCESS — guestUid:', guestUid);
        for (const { cand } of pendingGuestCands.splice(0)) {
          try { await pc.addIceCandidate(new RTCIceCandidate(cand)); } catch (_) {}
        }
      } catch (e) {
        console.error('[DIAG-17] HOST setRemoteDescription FAILED — guestUid:', guestUid, e.name, e.message);
      }
    }
    if (d.guestCandidates) {
      for (const [key, cand] of Object.entries(d.guestCandidates)) {
        if (appliedGuestCandIds.has(key)) continue;   // duplicate signaling events are ignored
        appliedGuestCandIds.add(key);
        if (!pc.remoteDescription) { pendingGuestCands.push({ key, cand }); continue; }
        try { await pc.addIceCandidate(new RTCIceCandidate(cand)); } catch (_) {}
      }
    }
  }, err => {
    console.warn('[SNX-GUESTBOX] guest signaling listener failed:', guestUid, err && err.message);
  });
}

// Close one attempt's connection and listeners (the slot and box stay).
function _hostClosePeerOnly(peer) {
  if (!peer) return;
  if (peer.connectTimer) { clearTimeout(peer.connectTimer); peer.connectTimer = null; }
  if (peer.graceTimer)   { clearTimeout(peer.graceTimer);   peer.graceTimer = null; }
  if (peer.sigUnsub) { try { peer.sigUnsub(); } catch (_) {} peer.sigUnsub = null; }
  if (peer.pc) {
    const pc = peer.pc;
    try { pc.ontrack = null; pc.onicecandidate = null; pc.onconnectionstatechange = null; pc.oniceconnectionstatechange = null; } catch (_) {}
    try { pc.close(); } catch (_) {}
  }
}

/**
 * Release a guest completely: connection, slot, the box, and what viewers
 * receive. Does NOT affect other guests or the normal Live broadcast.
 * @param {string}  [signal]  – value for the guest's hostEnded flag
 *                              ('removed' | 'ended' | 'failed'); null = don't write.
 */
function _hostCleanupGuest(guestUid, roomId, db, signal) {
  const peer = _guestPeers.get(guestUid);
  const slot = _hostSlotOf(guestUid);
  if (!peer && slot < 0) return;
  _guestPeers.delete(guestUid);
  _hostClosePeerOnly(peer);
  // LIVEKIT-001: removed / failed guests are also taken off LiveKit (server-side)
  const _sigLk = (signal === undefined) ? 'removed' : signal;
  if (peer && peer.lk && (_sigLk === 'removed' || _sigLk === 'failed') && window.snxSfu && window.snxSfu.isConnected) {
    try { Promise.resolve(window.snxSfu.removeGuest(guestUid)).catch(() => {}); } catch (_) {}
  }

  if (slot >= 0) {
    _hostSlots[slot] = null;
    _hostForwardSlot(slot);     // viewers stop receiving this guest
    _hostWriteSlot(slot);       // slot is free again
  }

  // Box: keep "Connection lost / failed" visible briefly, then remove —
  // dead boxes no longer pile up and block slots.
  if (_boxState.has(guestUid)) {
    const st = _boxState.get(guestUid).state;
    const delay = (st === 'disconnected' || st === 'failed') ? 2500 : 0;
    setTimeout(() => {
      if (_hostSlotOf(guestUid) < 0 && _boxState.has(guestUid)) window.snxBoxManager.removeGuest(guestUid);
    }, delay);
  }

  // Tell the guest's app (removed / live ended / failed) before clearing data
  const sig = (signal === undefined) ? 'removed' : signal;
  if (sig !== null && db && roomId) {
    try { set(ref(db, 'guestSignaling/' + roomId + '/' + guestUid + '/hostEnded'), sig); } catch (_) {}
  }
  setTimeout(() => {
    if (!db || !roomId || _hostSlotOf(guestUid) >= 0) return;   // re-accepted meanwhile
    try { remove(ref(db, 'guestSignaling/' + roomId + '/' + guestUid)); } catch (_) {}
    try { remove(ref(db, 'guestRequests/' + roomId + '/' + guestUid)); } catch (_) {}
  }, 3000);

  console.log('[SNX-HOST-GUEST] guest released — guestUid:', guestUid, 'guests on stage:', _hostSlotCount());
}

/**
 * Release ALL guests — called when the host ends Live.
 */
function _hostCleanupAllGuests(roomId, db) {
  const uids = new Set([..._guestPeers.keys(), ..._hostSlots.filter(Boolean).map(x => x.uid)]);
  if (uids.size) console.log('[SNX-HOST-GUEST] releasing', uids.size, 'guest(s) on Live end');
  for (const guestUid of uids) {
    _hostCleanupGuest(guestUid, roomId, db, 'ended');
    window.snxBoxManager.removeGuest(guestUid);
  }
  for (let i = 0; i < _hostSlots.length; i++) _hostSlots[i] = null;
  if (db && roomId) { try { remove(ref(db, 'liveRooms/' + roomId + '/guests')); } catch (_) {} }
}

/* ──────────────────────────────────────────────────────────
   VIEWER / GUEST SIDE
────────────────────────────────────────────────────────── */

/**
 * Called after the host accepts the viewer as a guest.
 * Acquires camera + microphone, waits for the host's offer,
 * creates answer, exchanges ICE.
 */
async function _guestJoinAsViewer(roomId, db, btn) {
  const user = _user();
  if (!user || !roomId || !db) return;

  // ── DIAG STEP 2 — GUEST RECEIVED ACCEPTED ──
  console.log('[DIAG-2] GUEST RECEIVED ACCEPTED — roomId:', roomId, 'guestUid:', user.uid);
  console.log('[DIAG-2] guestSignaling path will be: guestSignaling/' + roomId + '/' + user.uid);

  // Fetch fresh TURN credentials for the guest peer connection.
  await _fetchTurnConfig();

  // ── DIAG STEP 3 — GUEST getUserMedia START ──
  console.log('[DIAG-3] GUEST getUserMedia START — roomId:', roomId, 'guestUid:', user.uid);
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    console.error('[DIAG-3] GUEST getUserMedia UNAVAILABLE — not in secure context or API missing',
      'location.protocol:', location.protocol, 'roomId:', roomId, 'guestUid:', user.uid);
    if (typeof toastNotification === 'function')
      toastNotification('⛔ Camera access requires HTTPS. Please use a secure connection.');
    if (btn) { btn.textContent = '🎙 Request to Join'; btn.disabled = false; btn.dataset.reqPending = ''; }
    return;
  }

  // ── Request camera + microphone ──
  let guestStream;
  try {
    guestStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    // ── DIAG STEP 4 — GUEST getUserMedia SUCCESS ──
    console.log('[DIAG-4] GUEST getUserMedia SUCCESS — roomId:', roomId, 'guestUid:', user.uid,
      'tracks:', guestStream.getTracks().length);
    // ── DIAG STEP 5 — GUEST CAMERA TRACK ──
    const vt = guestStream.getVideoTracks();
    console.log('[DIAG-5] GUEST CAMERA TRACK —', vt.length ? 'OK' : 'NONE',
      '— roomId:', roomId, 'guestUid:', user.uid,
      vt.length ? ('label: ' + vt[0].label + ' readyState: ' + vt[0].readyState) : '');
    // ── DIAG STEP 6 — GUEST MICROPHONE TRACK ──
    const at = guestStream.getAudioTracks();
    console.log('[DIAG-6] GUEST MICROPHONE TRACK —', at.length ? 'OK' : 'NONE',
      '— roomId:', roomId, 'guestUid:', user.uid,
      at.length ? ('label: ' + at[0].label + ' readyState: ' + at[0].readyState) : '');
  } catch (e) {
    // ── DIAG STEP 4 — GUEST getUserMedia FAIL ──
    console.error('[DIAG-4] GUEST getUserMedia FAILED — roomId:', roomId, 'guestUid:', user.uid,
      'errorName:', e.name, 'errorMessage:', e.message);
    const msg =
      (e.name === 'NotAllowedError' || e.name === 'PermissionDeniedError')
        ? '⛔ CAMERA/MICROPHONE PERMISSION REQUIRED — allow access in browser settings.'
        : e.name === 'NotFoundError'
          ? '⛔ No camera/microphone found on this device.'
          : e.name === 'NotReadableError'
            ? '⛔ Camera is already in use by another app.'
            : e.name === 'OverconstrainedError'
              ? '⛔ Camera constraints could not be satisfied on this device.'
              : e.name === 'AbortError'
                ? '⛔ Camera access was aborted.'
                : '⛔ Could not access camera: ' + e.name + ' — ' + e.message;
    if (typeof toastNotification === 'function') toastNotification(msg);
    // Restore button
    if (btn) { btn.textContent = '🎙 Request to Join'; btn.disabled = false; btn.dataset.reqPending = ''; }
    return;
  }

  _guestViewerStream  = guestStream;
  _guestViewerRoomId  = roomId;
  _guestViewerUid     = user.uid;
  _guestLeaving       = false;

  // ── SFU guest media path ──────────────────────────────────────────────────
  // When snxSfu is available, the guest connects to the LiveKit room directly
  // and publishes their camera/mic. The SFU distributes their stream to the
  // host and all other participants automatically.
  // Firebase is used only to signal acceptance (already done above in
  // _viewerSendRequest → boxRequest update).
  if (_sfuAvailable()) {
    console.log('[SFU] Guest: connecting to room — roomId:', roomId, 'guestUid:', user.uid);
    try {
      const { token, url: sfuUrl } = await window.snxSfu.fetchToken(
        roomId, user.uid, /* canPublish */ true
      );
      // Disconnect any existing viewer-mode SFU connection before joining as guest
      if (_S.viewSfuToken) {
        try { window.snxSfu.disconnect(); } catch (_) {}
        _S.viewSfuToken = null;
        _vg.lk = {};
      }

      // ── Open the guest stage UI BEFORE connecting to SFU ──
      // This ensures _boxState has the '_host_' entry registered before
      // _buildGuestSfuCallbacks.onTrackSubscribed fires during connect().
      if (typeof toastNotification === 'function') toastNotification('🎙 You are now LIVE!');
      _openGuestStageView(roomId, db, guestStream);

      // LIVEKIT-001: the host's video must arrive on LiveKit, else the guest
      // switches to the direct connection (the host may not be on LiveKit).
      let _hostSeen = null;
      const hostVideo = new Promise(res => { _hostSeen = res; });
      await window.snxSfu.connect({
        sfuUrl,
        token,
        roomName:  roomId,
        uid:       user.uid,
        role:      'guest',
        callbacks: _buildGuestSfuCallbacks(roomId, _S.viewHostId, () => _hostSeen && _hostSeen(true)),
      });
      await window.snxSfu.publishLocalStream(guestStream);
      const gotHost = await Promise.race([hostVideo, new Promise(r => setTimeout(() => r(false), _LK_HOST_WAIT_MS))]);
      if (!gotHost) throw new Error('no host video on LiveKit');
      if (_guestLeaving || !_guestStageActive) return;   // left while connecting
      _guestPublishMedia();
      console.log('[SFU] Guest connected and publishing — roomId:', roomId);

      // ── Listen for hostEnded signal on guestSignaling ──
      // (host uses this to signal removal or live end)
      _guestWatchHostEnded(roomId, db, user.uid);
      return;   // SFU path complete — skip P2P handshake below

    } catch (sfuErr) {
      console.error('[SFU] Guest connect failed — falling back to P2P:', sfuErr.message);
      try { window.snxSfu.disconnect(); } catch (_) {}
      if (_guestLeaving) return;
      // LIVEKIT-001: ask the host for the direct connection
      try { await update(ref(db, 'guestSignaling/' + roomId + '/' + user.uid), { p2p: Date.now() }); } catch (_) {}
      // If the guest stage was already opened, clean it up before the P2P fallback
      // re-opens it with a fresh state.
      if (_guestStageActive) {
        _guestStageActive = false;
        _S._guestStageOpen = false;
        const _sfuStage = _getStage();
        if (_sfuStage) {
          _sfuStage.classList.remove('is-guest-stage');
          const _sfuDock = _sfuStage.querySelector('.snx-guest-controls');
          if (_sfuDock) _sfuDock.remove();
          _boxState.forEach(b => { if (b.el && b.el.parentNode) b.el.parentNode.removeChild(b.el); });
          _boxState.clear();
          delete _sfuStage.dataset.boxes;
          delete _sfuStage.dataset.layout;
        }
        const _sfuLoader = _el('snxViewerLoader');
        if (_sfuLoader) _sfuLoader.style.display = '';
        const _sfuVid = _el('snxLiveViewerVideo');
        if (_sfuVid) _sfuVid.style.display = '';
      }
      // Fall through to P2P path
    }
  }

  // ── P2P guest media path (fallback) ──────────────────────────────────────
  // Wait for host's SDP offer on guestSignaling, exchange ICE, connect.
  // ── P2P path ──────────────────────────────────────────────────────────────
  _guestRejoins = 0;
  const ok = await _guestConnectP2P(roomId, db, user, guestStream, { prevSdp: null, timeoutMs: 15000 });
  if (!ok) {
    if (typeof toastNotification === 'function') toastNotification('⚠️ Host did not respond in time. Please try again.');
    try { guestStream.getTracks().forEach(t => t.stop()); } catch (_) {}
    _guestViewerStream = null;
    if (btn) { btn.textContent = '🎙 Request to Join'; btn.disabled = false; btn.dataset.reqPending = ''; }
    return;
  }

  // Host signals: 'removed' (taken off stage), 'ended' (Live over), 'failed'
  _guestWatchHostEnded(roomId, db, user.uid);

  if (typeof toastNotification === 'function') toastNotification('🎙 You are now LIVE!');
  _openGuestStageView(roomId, db, guestStream);
}

/* ── [GUESTBOX-001] Guest P2P connection with rejoin ───────────────────────── */
let _guestRejoins        = 0;
let _guestHostEndedUnsub = null;
let _guestLastOfferSdp   = null;
let _guestLeaving        = false;

function _guestWatchHostEnded(roomId, db, uid) {
  if (_guestHostEndedUnsub) { try { _guestHostEndedUnsub(); } catch (_) {} }
  const hostEndedRef = ref(db, 'guestSignaling/' + roomId + '/' + uid + '/hostEnded');
  _guestHostEndedUnsub = onValue(hostEndedRef, snap => {
    if (!snap.exists() || !snap.val()) return;
    const signal = snap.val();
    try { _guestHostEndedUnsub(); } catch (_) {}
    _guestHostEndedUnsub = null;
    if (signal === 'removed' && typeof toastNotification === 'function') toastNotification('👋 The host removed you from the stage.');
    _guestLeaveStage(signal === true || signal === 'ended');
  });
}

// Tell the host (and through it, viewers) whether the mic / camera are on.
function _guestPublishMedia() {
  const db = _db(), roomId = _guestViewerRoomId, uid = _guestViewerUid, st = _guestViewerStream;
  if (!db || !roomId || !uid || !st) return;
  const a = st.getAudioTracks()[0], v = st.getVideoTracks()[0];
  update(ref(db, 'guestSignaling/' + roomId + '/' + uid + '/media'), {
    mic: !!(a && a.enabled && a.readyState === 'live'),
    cam: !!(v && v.enabled && v.readyState === 'live'),
  }).catch(() => {});
}

/**
 * Wait for the host's offer (a new one, when prevSdp is given), answer it and
 * exchange ICE. Resolves true once the answer is written, false on timeout
 * or error. Connection drops start _guestTryRejoin.
 */
async function _guestConnectP2P(roomId, db, user, guestStream, opts) {
  const sigRef   = ref(db, 'guestSignaling/' + roomId + '/' + user.uid);
  const offerRef = ref(db, 'guestSignaling/' + roomId + '/' + user.uid + '/offer');

  let offerData;
  try {
    offerData = await new Promise((resolve, reject) => {
      let unsub = null;
      const t = setTimeout(() => { try { unsub && unsub(); } catch (_) {} reject(new Error('offer-timeout')); }, opts.timeoutMs || 15000);
      unsub = onValue(offerRef, snap => {
        if (!snap.exists()) return;
        const o = snap.val();
        if (!o || !o.sdp || (opts.prevSdp && o.sdp === opts.prevSdp)) return;   // wait for a NEW offer
        clearTimeout(t);
        try { unsub(); } catch (_) {}
        resolve(o);
      });
    });
  } catch (e) {
    console.error('[DIAG-10] GUEST OFFER WAIT TIMED OUT — roomId:', roomId, 'guestUid:', user.uid);
    return false;
  }
  if (_guestLeaving) return false;
  _guestLastOfferSdp = offerData.sdp;

  const pc = new RTCPeerConnection(_buildIceConfig());
  _guestViewerPc = pc;
  guestStream.getTracks().forEach(t => pc.addTrack(t, guestStream));

  const pendingGuestCands = [];
  let answerWritten = false;
  pc.onicecandidate = async ({ candidate }) => {
    if (!candidate || _guestViewerPc !== pc) return;
    if (!answerWritten) { pendingGuestCands.push(candidate.toJSON()); return; }
    try { await set(push(ref(db, 'guestSignaling/' + roomId + '/' + user.uid + '/guestCandidates')), candidate.toJSON()); }
    catch (e) { console.error('[DIAG-20] GUEST ICE WRITE ERROR —', e.message); }
  };

  pc.onconnectionstatechange = () => {
    if (_guestViewerPc !== pc) return;
    const state = pc.connectionState;
    console.log('[DIAG-25] GUEST CONNECTION STATE:', state, '— roomId:', roomId);
    if (state === 'connected') {
      if (_guestViewerReconnTimer) { clearTimeout(_guestViewerReconnTimer); _guestViewerReconnTimer = null; }
      _guestRejoins = 0;
      const you = _boxState.get('_you_');
      if (you) _setBxState('_you_', 'ready');
      _guestPublishMedia();
    } else if (state === 'disconnected') {
      // Give the network a few seconds to recover by itself, then rejoin.
      if (!_guestViewerReconnTimer) {
        const you = _boxState.get('_you_');
        if (you) _setBxState('_you_', 'reconnecting');
        _guestViewerReconnTimer = setTimeout(() => {
          _guestViewerReconnTimer = null;
          if (_guestViewerPc === pc && pc.connectionState !== 'connected') _guestTryRejoin(roomId, db, user, guestStream);
        }, 5000);
      }
    } else if (state === 'failed') {
      if (_guestViewerReconnTimer) { clearTimeout(_guestViewerReconnTimer); _guestViewerReconnTimer = null; }
      _guestTryRejoin(roomId, db, user, guestStream);
    }
  };

  try {
    await pc.setRemoteDescription(new RTCSessionDescription({ type: offerData.type, sdp: offerData.sdp }));
  } catch (e) {
    console.error('[DIAG-11] GUEST setRemoteDescription FAILED —', e.name, e.message);
    _guestClosePc(pc);
    return false;
  }

  // Host ICE (duplicate events ignored)
  const appliedHostCandIds = new Set();
  if (_guestViewerSigUnsub) { try { _guestViewerSigUnsub(); } catch (_) {} }
  _guestViewerSigUnsub = onValue(ref(db, 'guestSignaling/' + roomId + '/' + user.uid + '/hostCandidates'), async snap => {
    if (!snap.exists() || _guestViewerPc !== pc) return;
    for (const [key, cand] of Object.entries(snap.val())) {
      if (appliedHostCandIds.has(key)) continue;
      appliedHostCandIds.add(key);
      try { await pc.addIceCandidate(new RTCIceCandidate(cand)); } catch (_) {}
    }
  });

  try {
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    await update(sigRef, { answer: { type: answer.type, sdp: answer.sdp } });
    answerWritten = true;
  } catch (e) {
    console.error('[DIAG-13/15] GUEST ANSWER FAILED —', e.name, e.message);
    _guestClosePc(pc);
    return false;
  }
  for (const cand of pendingGuestCands.splice(0)) {
    try { await set(push(ref(db, 'guestSignaling/' + roomId + '/' + user.uid + '/guestCandidates')), cand); } catch (_) {}
  }
  _guestPublishMedia();
  return true;
}

function _guestClosePc(pc) {
  if (!pc) return;
  try { pc.ontrack = null; pc.onicecandidate = null; pc.onconnectionstatechange = null; } catch (_) {}
  try { pc.close(); } catch (_) {}
  if (_guestViewerPc === pc) _guestViewerPc = null;
}

// The connection to the host dropped: ask for a fresh one (keeps the slot).
async function _guestTryRejoin(roomId, db, user, guestStream) {
  if (_guestLeaving || !_guestStageActive) return;
  if (_guestRejoins >= _GUEST_MAX_REJOINS) {
    if (typeof toastNotification === 'function') toastNotification('📡 Connection to the host was lost.');
    _guestLeaveStage(false);
    return;
  }
  _guestRejoins++;
  console.log('[SNX-GUESTBOX] rejoining, attempt', _guestRejoins);
  if (typeof toastNotification === 'function') toastNotification('📡 Reconnecting to the stage…');
  const you = _boxState.get('_you_');
  if (you) _setBxState('_you_', 'reconnecting');
  _guestClosePc(_guestViewerPc);
  try { await update(ref(db, 'guestSignaling/' + roomId + '/' + user.uid), { rejoin: Date.now() }); } catch (_) {}
  const ok = await _guestConnectP2P(roomId, db, user, guestStream, { prevSdp: _guestLastOfferSdp, timeoutMs: 20000 });
  if (!ok && !_guestLeaving && _guestStageActive) {
    if (typeof toastNotification === 'function') toastNotification('📡 Could not reconnect to the stage.');
    _guestLeaveStage(false);
  }
}

/**
 * Open the two-person (or N-person) stage view for an accepted guest.
 *
 * The guest's normal viewer WebRTC connection (_S.viewPc) delivers the host
 * broadcast stream.  We capture that stream, build a mini box-stage, and add
 * the guest's own local camera as a muted "YOU" preview tile.
 */
function _openGuestStageView(roomId, db, localStream) {
  // Reset stale active flag so a previously crashed session doesn't block re-entry.
  // _guestLeaveStage always sets this to false; guard only true re-entrancy within
  // the same acceptance flow.
  if (_guestStageActive) {
    console.warn('[SNX-GUEST-STAGE] Re-entry blocked — already active. Resetting first.');
    _guestStageActive = false;
  }
  _guestStageActive = true;

  const stage = _getStage();
  if (!stage) {
    console.warn('[SNX-GUEST-STAGE] No stage element found');
    _guestStageActive = false;
    return;
  }

  // ── Kill the connecting loader immediately and permanently for this session ──
  // Loader has z-index:60 and covers everything. We forcibly hide it and prevent
  // _setViewerStatus() callbacks from the underlying P2P viewer PC from re-showing it.
  const loader = _el('snxViewerLoader');
  if (loader) {
    loader.classList.remove('show');
    loader.style.display = 'none';    // belt-and-suspenders — block CSS .show re-adds
  }

  // Silence the underlying viewer status callbacks so they cannot re-show the loader
  // or stomp guest-stage state once we are live as a guest.
  _S._guestStageOpen = true;

  // Mark stage as guest participant stage (enables guest-specific CSS)
  stage.classList.add('is-guest-stage');

  // ── Build or reuse the box grid ──
  // Remove any boxes already on screen (e.g. viewer box mode) — clearing
  // the map alone left their elements behind.
  _boxState.forEach(b => { if (b.el && b.el.parentNode) b.el.parentNode.removeChild(b.el); });
  _boxState.clear();
  _vg.boxMode = false;
  _ensureBoxGrid();

  // ── HOST box ──
  // P2P path: _S.viewPc already carries the host broadcast stream.
  // SFU path:  _S.viewPc is null; host stream arrives later via
  //            _buildGuestSfuCallbacks → onTrackSubscribed which calls
  //            snxBoxManager.setGuestStream / directly updates _boxState.
  //            We therefore register the box in _boxState NOW so the SFU
  //            callback can find it regardless of timing.
  const hostBox = _buildGuestBox('_host_', 'HOST', 'host');
  const grid = stage.querySelector('.snx-live-boxes');
  if (grid) grid.appendChild(hostBox.el);
  _boxState.set('_host_', hostBox);

  // Collect existing tracks from the viewer P2P PC (no-op when SFU is in use)
  function _attachHostStream() {
    const vpc = _S.viewPc;
    if (!vpc) return;
    // Build a fresh MediaStream from all current receiver tracks
    // GUESTBOX-001: host tracks only — guest slot tracks get their own boxes
    const hostStream = new MediaStream(_vgHostTracks(vpc));
    if (hostStream.getTracks().length > 0) {
      _guestStageHostStream = hostStream;
      hostBox.videoEl.srcObject = hostStream;
      hostBox.videoEl.muted = false;
      hostBox.videoEl.play().catch(() => {});
      _setBxState('_host_', 'ready');
    }
  }
  _attachHostStream();

  // Also hook ontrack so late-arriving P2P tracks are captured
  const origViewPcOntrack = _S.viewPc ? _S.viewPc.ontrack : null;
  if (_S.viewPc) {
    _S.viewPc.ontrack = (e) => {
      if (typeof origViewPcOntrack === 'function') origViewPcOntrack(e);
      _attachHostStream();
    };
  }

  // ── YOU box — local camera preview, ALWAYS muted ──
  const youBox = _buildGuestBox('_you_', 'YOU', 'you');
  if (grid) grid.appendChild(youBox.el);
  _boxState.set('_you_', youBox);

  if (localStream) {
    youBox.videoEl.srcObject = localStream;
    youBox.videoEl.muted = true;      // must be muted — no echo
    youBox.videoEl.play().catch(() => {});
    _setBxState('_you_', 'ready');
  }

  // ── Layout — set data-boxes BEFORE data-layout so CSS grid activates correctly ──
  _recalcGuestLayout();

  // ── Hide the solo viewer video (CSS already hides it via data-boxes; JS belt-and-suspenders) ──
  const viewerVid = _el('snxLiveViewerVideo');
  if (viewerVid) viewerVid.style.display = 'none';

  // ── Inject guest controls dock ──
  _attachGuestControls(roomId, db, localStream);

  // ── Active speaker detection ──
  _startGuestSpeakerDetection();

  _vgRender();   // GUESTBOX-001: show the other guests on stage too

  console.log('[SNX-GUEST-STAGE] Stage opened — roomId:', roomId);
}

/**
 * Build a minimal box element for the guest stage.
 * role: 'host' | 'you' | 'guest'
 */
function _buildGuestBox(uid, name, role) {
  const el = document.createElement('div');
  el.className = 'snx-box';
  el.dataset.uid   = uid;
  el.dataset.role  = role;
  el.dataset.state = 'connecting';

  const videoEl = document.createElement('video');
  videoEl.setAttribute('playsinline', '');
  videoEl.setAttribute('autoplay', '');
  videoEl.muted = (role === 'you');   // YOU box is always muted
  el.appendChild(videoEl);

  const label = document.createElement('div');
  label.className = 'snx-box-label';
  if (role === 'host')    label.textContent = '★ HOST';
  else if (role === 'you') label.textContent = 'YOU';
  else label.textContent = name || 'Guest';
  el.appendChild(label);

  // Connecting overlay
  const connEl = document.createElement('div');
  connEl.className = 'snx-box-connecting show';
  connEl.innerHTML =
    '<div class="snx-box-conn-ring"></div>' +
    '<div class="snx-box-conn-name">' + (role === 'host' ? 'HOST' : 'YOU') + '</div>' +
    '<div class="snx-box-conn-text">Connecting…</div>';
  el.appendChild(connEl);

  // Cam-off overlay
  const camOffEl = document.createElement('div');
  camOffEl.className = 'snx-box-cam-off';
  camOffEl.innerHTML =
    '<span class="snx-box-cam-off-icon">📷</span>' +
    '<span class="snx-box-cam-off-name">' + (role === 'you' ? 'YOU' : 'Camera off') + '</span>';
  el.appendChild(camOffEl);

  const micOffEl = document.createElement('div');
  micOffEl.className = 'snx-box-mic-off';
  micOffEl.setAttribute('aria-label', 'Microphone muted');
  micOffEl.textContent = '🔇';
  el.appendChild(micOffEl);

  // Disconnected / reconnecting overlay (GUESTBOX-001)
  const discEl = document.createElement('div');
  discEl.className = 'snx-box-disconnected';
  discEl.innerHTML = '<span class="snx-box-disconnected-icon">📡</span><span class="snx-box-disconnected-text">Connection lost…</span>';
  el.appendChild(discEl);

  return { uid, name, role, state: 'connecting', el, videoEl };
}

/**
 * Recalculate data-boxes on the stage for the guest-side two-box layout.
 */
function _recalcGuestLayout() {
  const stage = _getStage();
  if (!stage) return;
  const count = _boxState.size;
  stage.dataset.boxes  = String(Math.max(1, count));
  stage.dataset.layout = 'auto';
}

/**
 * Inject the guest controls (mic / cam / leave) into the stage.
 */
function _attachGuestControls(roomId, db, localStream) {
  const stage = _getStage();
  if (!stage || stage.querySelector('.snx-guest-controls')) return;

  const dock = document.createElement('div');
  dock.className = 'snx-guest-controls';

  // Mic button
  let micOn = true;
  const micBtn = document.createElement('button');
  micBtn.className = 'snx-guest-ctrl-btn';
  micBtn.id = 'snxGuestMicBtn';
  micBtn.setAttribute('aria-label', 'Toggle microphone');
  micBtn.textContent = '🎤';
  micBtn.addEventListener('click', () => {
    micOn = !micOn;
    if (localStream) localStream.getAudioTracks().forEach(t => { t.enabled = micOn; });
    // Notify SFU — pauses/resumes the audio producer at the server so all
    // participants (host, viewers) immediately stop/restart receiving guest audio.
    if (_sfuAvailable() && window.snxSfu.isConnected) window.snxSfu.setMicMuted(!micOn);
    micBtn.textContent = micOn ? '🎤' : '🔇';
    micBtn.classList.toggle('off', !micOn);
    _setBoxMedia('_you_', micOn, camOn);
    _guestPublishMedia();   // GUESTBOX-001: host + viewers see the mute badge
  });

  // Cam button
  let camOn = true;
  const camBtn = document.createElement('button');
  camBtn.className = 'snx-guest-ctrl-btn';
  camBtn.id = 'snxGuestCamBtn';
  camBtn.setAttribute('aria-label', 'Toggle camera');
  camBtn.textContent = '📷';
  camBtn.addEventListener('click', () => {
    camOn = !camOn;
    if (localStream) localStream.getVideoTracks().forEach(t => { t.enabled = camOn; });
    // Notify SFU — pauses/resumes the video producer at the server so all
    // participants (host, viewers) immediately stop/restart receiving guest video.
    if (_sfuAvailable() && window.snxSfu.isConnected) window.snxSfu.setCamMuted(!camOn);
    camBtn.textContent = camOn ? '📷' : '🚫';
    camBtn.classList.toggle('off', !camOn);
    // Update YOU box cam-off overlay
    const youBox = _boxState.get('_you_');
    if (youBox) {
      const co = youBox.el.querySelector('.snx-box-cam-off');
      if (co) co.classList.toggle('show', !camOn);
    }
    _setBoxMedia('_you_', micOn, camOn);
    _guestPublishMedia();   // GUESTBOX-001: host + viewers see the camera-off placeholder
  });

  // Leave button
  const leaveBtn = document.createElement('button');
  leaveBtn.className = 'snx-guest-leave-btn';
  leaveBtn.id = 'snxGuestLeaveBtn';
  leaveBtn.setAttribute('aria-label', 'Leave stage');
  leaveBtn.textContent = '← LEAVE';
  leaveBtn.addEventListener('click', () => _guestLeaveStage(false));

  dock.appendChild(micBtn);
  dock.appendChild(camBtn);
  dock.appendChild(leaveBtn);
  stage.appendChild(dock);
}

/**
 * Poll active speaker state using getStats() on the guest peer connection.
 * Adds/removes .snx-box-speaking on the host and you boxes.
 * Runs every 1.5 s. Only starts if audiocontext-free stats are available.
 */
function _startGuestSpeakerDetection() {
  if (_guestStageSpeakerTimer) return;
  const INTERVAL = 1500;
  const THRESHOLD = 0.01;   // audio level threshold (0–1 scale)

  async function _poll() {
    const vpc = _S.viewPc;
    if (!vpc || !vpc.getStats) return;
    try {
      const stats = await vpc.getStats();
      let hostLevel = 0;
      stats.forEach(r => {
        if (r.type === 'inbound-rtp' && r.kind === 'audio') {
          hostLevel = Math.max(hostLevel, r.audioLevel || 0);
        }
      });
      const hostBox = _boxState.get('_host_');
      if (hostBox) hostBox.el.classList.toggle('snx-box-speaking', hostLevel > THRESHOLD);
    } catch (_) {}

    // YOU box — check local mic track via captureStream or just reflect enabled state
    // We can't easily measure local mic level without AudioContext, so just
    // highlight when mic is unmuted (track.enabled).
    const guestStream = _guestViewerStream;
    const youBox = _boxState.get('_you_');
    if (youBox && guestStream) {
      const atracks = guestStream.getAudioTracks();
      const micActive = atracks.length > 0 && atracks[0].enabled;
      youBox.el.classList.toggle('snx-box-speaking', micActive);
    }
  }

  _guestStageSpeakerTimer = setInterval(_poll, INTERVAL);
}

function _stopGuestSpeakerDetection() {
  if (_guestStageSpeakerTimer) {
    clearInterval(_guestStageSpeakerTimer);
    _guestStageSpeakerTimer = null;
  }
}

/**
 * Guest leaves the stage (tap LEAVE or host ended the Live).
 * @param {boolean} hostEnded  – true when the host ended Live (vs guest tapping Leave)
 */
function _guestLeaveStage(hostEnded) {
  // GUESTBOX-001: tell the host right away when the guest leaves on their
  // own, so the slot is freed now (not after a connection timeout).
  if (!_guestLeaving && !hostEnded && _guestViewerRoomId && _guestViewerUid) {
    const db0 = _db();
    if (db0) update(ref(db0, 'guestSignaling/' + _guestViewerRoomId + '/' + _guestViewerUid), { left: true }).catch(() => {});
  }
  _guestLeaving = true;
  if (!_guestStageActive) {
    _guestViewerCleanup();
    return;
  }
  _guestStageActive = false;
  _S._guestStageOpen = false;
  _stopGuestSpeakerDetection();

  // Remove guest-stage chrome
  const stage = _getStage();
  if (stage) {
    stage.classList.remove('is-guest-stage');
    const dock = stage.querySelector('.snx-guest-controls');
    if (dock) dock.remove();
    // Remove box grid guest boxes
    _boxState.forEach(b => {
      if (b.el && b.el.parentNode) b.el.parentNode.removeChild(b.el);
    });
    _boxState.clear();
    // Restore dataset so CSS reverts to solo-video mode
    delete stage.dataset.boxes;
    delete stage.dataset.layout;
  }

  // Restore loader element so the re-opened viewer screen can show it again
  const _leaveLoader = _el('snxViewerLoader');
  if (_leaveLoader) _leaveLoader.style.display = '';

  // Restore solo viewer video visibility
  const _leaveVid = _el('snxLiveViewerVideo');
  if (_leaveVid) _leaveVid.style.display = '';
  _guestStageHostStream = null;
  _stopGuestSpeakerDetection();

  // Disconnect SFU guest connection
  if (_sfuAvailable()) {
    try { window.snxSfu.disconnect(); } catch (_) {}
  }

  // Clean up P2P WebRTC + media (no-op when SFU was used)
  _guestViewerCleanup();

  if (hostEnded) {
    // Host ended the live — show ended screen
    _onViewerHostEnded();
  } else {
    // Guest chose to leave — return to normal viewer mode
    const roomId = _S.viewRoomId;
    if (roomId) {
      if (typeof toastNotification === 'function') toastNotification('👋 You left the stage.');
      // Close the existing viewer broadcast connection and state cleanly,
      // then re-open viewer screen with a fresh session.
      // Small delay so cleanup can complete before re-opening.
      setTimeout(() => {
        // Close old viewer PC and unsubs (does NOT show ended screen)
        if (_S.viewPc) { try { _S.viewPc.close(); } catch (_) {} _S.viewPc = null; }
        for (const fn of _S.viewUnsubs) { try { fn(); } catch (_) {} }
        _S.viewUnsubs = [];
        if (_S.viewPresRef) { try { remove(_S.viewPresRef); } catch (_) {} _S.viewPresRef = null; }
        _openViewerScreen(roomId);
      }, 400);
    } else {
      _closeOverlay();
    }
  }
}

/**
 * Clean up the viewer-side guest connection.
 * Called on leave, disconnect, or host cleanup.
 * Does NOT affect normal viewer playback or other features.
 */
function _guestViewerCleanup() {
  _guestLeaving = true;
  if (_guestHostEndedUnsub) { try { _guestHostEndedUnsub(); } catch (_) {} _guestHostEndedUnsub = null; }
  if (_guestViewerReconnTimer) {
    clearTimeout(_guestViewerReconnTimer);
    _guestViewerReconnTimer = null;
  }

  if (_guestViewerSigUnsub) {
    try { _guestViewerSigUnsub(); } catch (_) {}
    _guestViewerSigUnsub = null;
  }

  const pc = _guestViewerPc;
  _guestViewerPc = null;
  if (pc) {
    try { pc.ontrack = null; } catch (_) {}
    try { pc.onicecandidate = null; } catch (_) {}
    try { pc.onconnectionstatechange = null; } catch (_) {}
    try { pc.close(); } catch (_) {}
  }

  const stream = _guestViewerStream;
  _guestViewerStream = null;
  if (stream) {
    try { stream.getTracks().forEach(t => t.stop()); } catch (_) {}
  }

  // Clean up signaling data
  const roomId = _guestViewerRoomId;
  const uid    = _guestViewerUid;
  if (roomId && uid) {
    const db = _db();
    if (db) {
      setTimeout(() => {
        try { remove(ref(db, 'guestSignaling/' + roomId + '/' + uid)); } catch (_) {}
        try { remove(ref(db, 'guestRequests/' + roomId + '/' + uid)); } catch (_) {}
      }, 1000);
    }
    const fs = window._snxFirestore;
    if (fs && fs.deleteDoc && fs.doc && fs.db) {
      const reqId = roomId + '_' + uid;
      setTimeout(async () => {
        try { await fs.deleteDoc(fs.doc(fs.db, 'boxRequests', reqId)); } catch (_) {}
      }, 1000);
    }
  }

  _guestViewerRoomId = null;
  _guestViewerUid    = null;

  console.log('[SNX-GUEST] viewer guest cleanup complete');
}

/* ══════════════════════════════════════════════════════════
   SHADOW CHAT BOT — LIVE AI MODERATION PANEL
   Host-only compact moderation status panel.

   Architecture:
   • Reads window._aiModerationEnabled (set by Firestore siteSettings listener
     in index.html — same global used by all other snxAIScan call sites).
   • Polls the existing Firestore aiModerationLog collection (limit 8, desc)
     to show recent Live-comment flags surfaced by snxAIScan.
   • Injected into .snx-live-stage.is-host — invisible on viewer/guest stage.
   • No new Firebase paths. No new AI system. Uses existing snxAIScan only.
   • Live media path (WebRTC, ICE, signaling, boxes) is completely untouched.
   • AI failure never blocks Live.
════════════════════════════════════════════════════════════ */

let _liveModPanelEl     = null;   // DOM element
let _liveModPollTimer   = null;   // setInterval for log refresh
let _liveModPanelOpen   = false;  // toggle state
const _LIVE_MOD_POLL_MS = 20000; // refresh every 20 s

/** Inject the panel into the host stage and start polling. */
function _initLiveModerationPanel(roomId) {
  // Destroy any stale panel from a previous session
  _destroyLiveModerationPanel();

  // Defer until the stage DOM is ready (same pattern as _attachBoxesOnStageOpen)
  setTimeout(() => {
    const stage = _getStage();
    if (!stage || !stage.classList.contains('is-host')) return;
    if (stage.querySelector('.snx-live-mod-panel')) return;

    const panel = document.createElement('div');
    panel.className = 'snx-live-mod-panel';
    panel.id = 'snxLiveModPanel';
    panel.innerHTML = _buildModPanelHTML();
    stage.appendChild(panel);
    _liveModPanelEl = panel;

    // Toggle button
    const toggleBtn = panel.querySelector('.snx-mod-toggle-btn');
    if (toggleBtn) {
      toggleBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        _liveModPanelOpen = !_liveModPanelOpen;
        _renderModPanelState(panel);
      });
    }

    // Initial render
    _renderModPanelState(panel);

    // Poll moderation log
    _liveModPollTimer = setInterval(() => _refreshModPanelLog(panel, roomId), _LIVE_MOD_POLL_MS);
    // Immediate first load
    _refreshModPanelLog(panel, roomId);

    _log('Live mod panel initialised');
  }, 150);
}

/** Tear down the panel and stop polling. */
function _destroyLiveModerationPanel() {
  if (_liveModPollTimer) { clearInterval(_liveModPollTimer); _liveModPollTimer = null; }
  if (_liveModPanelEl)   { try { _liveModPanelEl.remove(); } catch (_) {} _liveModPanelEl = null; }
  _liveModPanelOpen = false;
}

/** Build the initial static HTML skeleton for the panel. */
function _buildModPanelHTML() {
  return `
<button class="snx-mod-toggle-btn" aria-label="AI Moderation Panel">
  <span class="snx-mod-btn-icon">🤖</span>
  <span class="snx-mod-btn-label">AI MOD</span>
  <span class="snx-mod-status-dot" id="snxModStatusDot"></span>
</button>
<div class="snx-mod-drawer" id="snxModDrawer">
  <div class="snx-mod-header">
    <span class="snx-mod-title">🤖 AI Moderation</span>
    <span class="snx-mod-badge" id="snxModBadge">—</span>
  </div>
  <div class="snx-mod-flags" id="snxModFlags">
    <div class="snx-mod-empty">No flags in this session.</div>
  </div>
  <div class="snx-mod-footer">AI assists — host retains control.</div>
</div>`;
}

/** Sync the panel's open/closed state and AI on/off status. */
function _renderModPanelState(panel) {
  if (!panel) return;
  const drawer = panel.querySelector('#snxModDrawer');
  const dot    = panel.querySelector('#snxModStatusDot');
  const badge  = panel.querySelector('#snxModBadge');
  const isOn   = window._aiModerationEnabled !== false;

  if (drawer) drawer.classList.toggle('open', _liveModPanelOpen);
  if (dot) {
    dot.className = 'snx-mod-status-dot ' + (isOn ? 'on' : 'off');
    dot.title     = isOn ? 'AI Moderation ON' : 'AI Moderation OFF';
  }
  if (badge) {
    badge.textContent  = isOn ? '🟢 ON' : '🔴 OFF';
    badge.style.color  = isOn ? '#39FF14' : '#ff5566';
  }
}

/** Refresh the recent flags list from the existing aiModerationLog. */
async function _refreshModPanelLog(panel, roomId) {
  if (!panel) return;
  const flagsEl = panel.querySelector('#snxModFlags');
  if (!flagsEl) return;

  // Sync status badge in case AI was toggled externally
  _renderModPanelState(panel);

  // If AI is off, show a clear note and stop
  if (window._aiModerationEnabled === false) {
    flagsEl.innerHTML = '<div class="snx-mod-unavail">⚠️ AI Moderation is OFF</div>';
    return;
  }

  // Use the existing window._snxFirestore (same as the rest of the app)
  const fs = window._snxFirestore;
  if (!fs || !fs.db || !fs.collection || !fs.query || !fs.orderBy || !fs.limit || !fs.getDocs) {
    flagsEl.innerHTML = '<div class="snx-mod-unavail">AI MODERATION TEMPORARILY UNAVAILABLE</div>';
    return;
  }

  try {
    const { db, collection, query, orderBy, limit, getDocs } = fs;
    // Read the last 8 entries from the shared aiModerationLog — same path used by
    // the Founder dashboard and moderator panel. No new collection.
    const snap = await getDocs(
      query(collection(db, 'aiModerationLog'), orderBy('createdAt', 'desc'), limit(8))
    );

    if (snap.empty) {
      flagsEl.innerHTML = '<div class="snx-mod-empty">No recent flags.</div>';
      return;
    }

    const rows = [];
    snap.forEach(doc => {
      const d = doc.data();
      // Show Live-comment flags first, then any other recent flags
      const isLive = (d.context || '').includes('live');
      const tsMs = d.createdAt && typeof d.createdAt.toMillis === 'function'
        ? d.createdAt.toMillis()
        : (d.ts || 0);
      const age = _fmtModAge(tsMs);
      const sevClass = d.type === 'action' ? 'snx-mod-flag-block' : 'snx-mod-flag-warn';
      const icon = d.type === 'escalated' ? '🚨' : d.type === 'action' ? '🚫' : '⚠️';
      rows.push({ isLive, html:
        `<div class="snx-mod-flag-row ${sevClass}">
          <span class="snx-mod-flag-icon">${icon}</span>
          <div class="snx-mod-flag-body">
            <div class="snx-mod-flag-cat">${_esc(d.category || d.type || '—')}</div>
            <div class="snx-mod-flag-user">${_esc(d.username || d.authorName || d.uid || '—')}${isLive ? ' · 🔴 Live' : ''}</div>
            <div class="snx-mod-flag-age">${age}</div>
          </div>
        </div>` });
    });

    // Live flags first
    rows.sort((a, b) => (b.isLive ? 1 : 0) - (a.isLive ? 1 : 0));
    flagsEl.innerHTML = rows.map(r => r.html).join('');
  } catch (e) {
    flagsEl.innerHTML = '<div class="snx-mod-unavail">AI MODERATION TEMPORARILY UNAVAILABLE</div>';
    _log('Live mod panel: Firestore read failed (' + e.message + ') — Live unaffected');
  }
}

/** Format a Firestore timestamp into a human-readable age string. */
function _fmtModAge(tsMs) {
  if (!tsMs) return '';
  const diff = Date.now() - tsMs;
  if (diff < 60000)    return 'just now';
  if (diff < 3600000)  return Math.floor(diff / 60000) + 'm ago';
  return Math.floor(diff / 3600000) + 'h ago';
}

_log('live.js loaded — SNS-2026-LIVE-008');
