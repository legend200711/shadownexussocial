/**
 * snx-tv-live.js — Shadow Nexus TV · Featured live broadcasts
 * Build: SNS-2026-TV-LIVE-001
 *
 * Lets the Founder put a broadcast from Shadow Nexus Live on a TV channel
 * (normally "Shadow Nexus Live").  TV does NOT stream the broadcast itself:
 * viewers see a "🔴 LIVE NOW" banner and one tap opens the site's own live
 * viewer (window.snxLiveOpenViewer from live.js — the same path the feed's
 * Live cards use).  live.js is not modified.
 *
 * Data
 *   RTDB   liveRooms/{roomId}            (read only — written by live.js)
 *            status 'live', lastHeartbeat, hostId, hostName, title, viewerCount
 *   Firestore tv_channels/{id}.liveFeature (Founder writes; existing rule)
 *            { roomId, hostId, hostName, title, featuredAt } or null
 *
 * A broadcast counts as live while status == 'live' and its heartbeat is
 * newer than 90 s (the same test live.js uses for its Live hub).  When it
 * ends the banner disappears by itself; the Founder's tab clears the
 * feature on the next look.
 *
 * Public API (window.SNXTvLive):
 *   setChannel(channel|null) — called by snx-tv.js when the channel changes
 *   mount(rootEl)            — Founder studio tab
 *   watch(roomId)            — leave TV and open the live viewer
 *
 * Fully removable: delete this file, its loader / SW entries, the
 * #snxTvLiveBanner element, the Live tab and the _liveHook() calls in
 * snx-tv.js.  Existing liveFeature fields are then simply ignored.
 */

'use strict';

(function (global) {

  const VERSION    = 'SNS-2026-TV-LIVE-001';
  const LOG        = '[SNX-TV-LIVE]';
  const STALE_MS   = 90000;
  const COL_CHANNELS = 'tv_channels';

  /* viewer state */
  let _channel   = null;     // active TV channel doc
  let _roomId    = null;     // featured room being watched
  let _roomOff   = null;     // RTDB unsubscribe
  let _room      = null;     // latest room data
  let _staleTimer = null;

  /* founder state */
  let _root      = null;
  let _roomsOff  = null;
  let _rooms     = [];       // live rooms (fresh)

  function _fs()  { return global._snxFirestore || {}; }
  function _rt()  { return global._snxRtdbApi || null; }
  function _rdb() { return global._snxLiveDB || null; }
  function _isFounder() { return global._snxRole === 'founder'; }
  function _esc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function _attrJson(v) { return JSON.stringify(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;'); }
  function _toast(m) { if (typeof global.toastNotification === 'function') global.toastNotification(m); else console.log(LOG, m); }

  /** Same freshness test as live.js (_filterActiveRooms). */
  function _isLive(r) {
    if (!r || r.status !== 'live') return false;
    const hb = r.lastHeartbeat || r.hostHb || r.startedAt || 0;
    return (Date.now() - hb) < STALE_MS;
  }

  /* ══ Viewer: banner ══════════════════════════════════════════ */

  function setChannel(ch) {
    _channel = ch || null;
    const f = _channel && _channel.liveFeature;
    const want = f && typeof f.roomId === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(f.roomId) ? f.roomId : null;
    if (want !== _roomId) {
      _unwatchRoom();
      _roomId = want;
      if (want) _watchRoom(want);
    }
    _renderBanner();
  }

  function _watchRoom(roomId) {
    const rt = _rt(), db = _rdb();
    if (!rt || !db) { console.warn(LOG, 'RTDB not available'); return; }
    try {
      const r = rt.ref(db, 'liveRooms/' + roomId);
      const cb = snap => { _room = snap.val(); _renderBanner(); };
      rt.onValue(r, cb, err => { console.warn(LOG, 'room read failed', err && err.message); });
      _roomOff = () => { try { rt.off(r, 'value', cb); } catch (_) {} };
    } catch (e) { console.warn(LOG, 'watch failed', e && e.message); }
    // Heartbeats can stop without a write (host lost connection) — recheck
    _staleTimer = setInterval(_renderBanner, 15000);
  }

  function _unwatchRoom() {
    if (_roomOff) { _roomOff(); _roomOff = null; }
    if (_staleTimer) { clearInterval(_staleTimer); _staleTimer = null; }
    _room = null;
  }

  function _renderBanner() {
    const el = document.getElementById('snxTvLiveBanner');
    if (!el) return;
    const live = _roomId && _isLive(_room);
    if (!live) { el.style.display = 'none'; el.innerHTML = ''; return; }
    const host = _room.hostName || (_channel.liveFeature && _channel.liveFeature.hostName) || 'A creator';
    const title = _room.title || '';
    const viewers = Number(_room.viewerCount) || 0;
    el.innerHTML =
      '<div style="display:flex;align-items:center;gap:8px;margin-top:6px;padding:6px 8px;border-radius:10px;border:1px solid rgba(255,51,85,.45);background:rgba(255,51,85,.1);">' +
        '<span style="flex:0 0 auto;color:#ff3355;font-weight:800;font-size:12px;">🔴 LIVE NOW</span>' +
        '<span style="flex:1;min-width:0;font-size:12px;color:#ffd6dc;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' +
          _esc(host) + (title ? ' — ' + _esc(title) : '') + (viewers ? ' · 👁 ' + viewers : '') + '</span>' +
        '<button type="button" style="flex:0 0 auto;min-height:32px;padding:4px 12px;border-radius:999px;border:1px solid rgba(255,51,85,.6);background:#ff3355;color:#fff;font-weight:800;font-size:12px;cursor:pointer;" ' +
          'onclick="window.SNXTvLive.watch(' + _attrJson(_roomId) + ')">▶ Watch live</button>' +
      '</div>';
    el.style.display = '';
  }

  /** Leave TV (stops playback through navTo) and open the live viewer. */
  function watch(roomId) {
    if (!roomId) return;
    const nav = global.realmNavTo || global.navTo;
    if (typeof nav === 'function') nav('livePage');
    const t0 = Date.now();
    (function open() {
      if (typeof global.snxLiveOpenViewer === 'function') { global.snxLiveOpenViewer(roomId); return; }
      if (Date.now() - t0 < 15000) setTimeout(open, 150);
      else _toast('Live is still loading — open it from the Live page.');
    })();
  }

  /* ══ Founder: studio tab ═════════════════════════════════════ */

  function _subscribeRooms() {
    if (_roomsOff) return;
    const rt = _rt(), db = _rdb();
    if (!rt || !db) { _rooms = []; return; }
    // LIVE-FIX-001: live rooms only, not every room ever made.
    const r = (typeof rt.query === 'function')
      ? rt.query(rt.ref(db, 'liveRooms'), rt.orderByChild('status'), rt.equalTo('live'))
      : rt.ref(db, 'liveRooms');
    const cb = snap => {
      const all = snap.val() || {};
      const byHost = {};
      Object.keys(all).forEach(k => {
        const v = all[k];
        if (!_isLive(v)) return;
        const room = { ...v, roomId: v.roomId || k };
        const prev = byHost[room.hostId];
        if (!prev || (room.startedAt || 0) > (prev.startedAt || 0)) byHost[room.hostId] = room;
      });
      _rooms = Object.values(byHost).sort((a, b) => (b.viewerCount || 0) - (a.viewerCount || 0));
      _roomsLoaded = true;
      _render();
    };
    rt.onValue(r, cb, err => console.warn(LOG, 'rooms read failed', err && err.message));
    _roomsOff = () => { try { rt.off(r, 'value', cb); } catch (_) {} };
  }

  function _channels() {
    const tv = global.SNXTv;
    const list = tv && typeof tv.getChannels === 'function' ? tv.getChannels() : [];
    return list.slice().sort((a, b) => (a.order || 0) - (b.order || 0));
  }

  function _render() {
    if (!_root || !_root.isConnected) { if (_roomsOff) { _roomsOff(); _roomsOff = null; } return; }
    const chans = _channels();
    const def = chans.some(c => c.id === 'nexus-live') ? 'nexus-live' : (chans[0] && chans[0].id) || '';
    const featured = chans.filter(c => c.liveFeature && c.liveFeature.roomId);
    const liveIds = new Set(_rooms.map(r => r.roomId));

    const featHtml = featured.length ? featured.map(c => {
      const f = c.liveFeature, on = liveIds.has(f.roomId);
      return '<div style="display:flex;gap:8px;align-items:center;border:1px solid rgba(255,51,85,.35);border-radius:10px;padding:8px 10px;margin-bottom:8px;">' +
        '<div style="flex:1;min-width:0;">' +
          '<div style="font-weight:700;color:#e6f5ff;">' + _esc(c.name || c.id) + '</div>' +
          '<div style="font-size:12px;color:' + (on ? '#ff8a9a' : '#5a8aaa') + ';">' + (on ? '🔴 Showing ' : 'Ended — ') + _esc(f.hostName || 'creator') + (f.title ? ' — ' + _esc(f.title) : '') + '</div>' +
        '</div>' +
        '<button class="snx-tv-btn" onclick="window.SNXTvLive._unfeature(' + _attrJson(c.id) + ')">' + (on ? 'Stop featuring' : 'Clear') + '</button>' +
      '</div>';
    }).join('') : '<div style="color:#4a7a9a;font-size:13px;margin-bottom:8px;">No live broadcast is featured on TV.</div>';

    const opts = chans.map(c => '<option value="' + _esc(c.id) + '"' + (c.id === def ? ' selected' : '') + '>' + _esc(c.name || c.id) + '</option>').join('');
    const roomsHtml = _rooms.length ? _rooms.map(r =>
      '<div style="display:flex;gap:8px;align-items:center;border:1px solid rgba(0,174,239,.2);border-radius:10px;padding:8px 10px;margin-bottom:8px;">' +
        '<div style="flex:1;min-width:0;">' +
          '<div style="font-weight:700;color:#e6f5ff;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">🔴 ' + _esc(r.hostName || 'Creator') + '</div>' +
          '<div style="font-size:12px;color:#8fc4e8;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + _esc(r.title || 'Untitled live') + ' · 👁 ' + (Number(r.viewerCount) || 0) + '</div>' +
        '</div>' +
        '<button class="snx-tv-btn snx-tv-btn-primary" onclick="window.SNXTvLive._feature(' + _attrJson(r.roomId) + ')">📺 Feature on TV</button>' +
      '</div>').join('')
      : '<div style="color:#4a7a9a;font-size:13px;">Nobody is live right now.</div>';

    const keepCh = (document.getElementById('snxTvLiveCh') || {}).value;
    _root.innerHTML =
      '<p style="font-size:12px;color:#5a8aaa;margin:0 0 10px;">Put a broadcast from Shadow Nexus Live on a TV channel. Viewers of that channel see a 🔴 LIVE NOW banner and can tap to watch it in Live. ' +
        'The channel keeps playing its normal programs, and the banner goes away when the broadcast ends.</p>' +
      '<div style="font-weight:700;color:#e6f5ff;margin-bottom:6px;">📺 Featured now</div>' + featHtml +
      '<div style="font-weight:700;color:#e6f5ff;margin:12px 0 6px;">🔴 Live right now</div>' +
      '<label style="display:block;font-size:11px;font-weight:700;color:#5a8aaa;text-transform:uppercase;">Feature on channel</label>' +
      '<select id="snxTvLiveCh" style="width:100%;margin:4px 0 10px;">' + opts + '</select>' +
      roomsHtml;
    if (keepCh) { const sel = document.getElementById('snxTvLiveCh'); if (sel && [...sel.options].some(o => o.value === keepCh)) sel.value = keepCh; }

    // Tidy up: clear features whose broadcast has ended
    featured.forEach(c => {
      const key = c.id + ':' + c.liveFeature.roomId;
      if (_roomsLoaded && !liveIds.has(c.liveFeature.roomId) && !_clearing[key]) {
        _clearing[key] = true;
        _unfeature(c.id, true);
      }
    });
  }
  let _roomsLoaded = false;
  const _clearing = {};

  async function _feature(roomId) {
    if (!_isFounder()) return;
    const room = _rooms.find(r => r.roomId === roomId);
    const chId = (document.getElementById('snxTvLiveCh') || {}).value;
    if (!room || !chId) { _toast('That broadcast is no longer live.'); return; }
    try {
      const { doc, updateDoc } = _fs();
      await updateDoc(doc(_fs().db, COL_CHANNELS, chId), {
        liveFeature: {
          roomId: room.roomId,
          hostId: String(room.hostId || ''),
          hostName: String(room.hostName || '').slice(0, 80),
          title: String(room.title || '').slice(0, 120),
          featuredAt: Date.now(),
        },
      });
      _toast('📺 ' + (room.hostName || 'The broadcast') + ' is now featured on TV.');
      setTimeout(_render, 600);
    } catch (e) {
      console.warn(LOG, 'feature failed', e);
      _toast('❌ Could not feature it: ' + (e && e.message));
    }
  }

  async function _unfeature(chId, quiet) {
    if (!_isFounder()) return;
    try {
      const { doc, updateDoc } = _fs();
      await updateDoc(doc(_fs().db, COL_CHANNELS, chId), { liveFeature: null });
      if (!quiet) _toast('Stopped featuring the live broadcast.');
      setTimeout(_render, 600);
    } catch (e) {
      console.warn(LOG, 'unfeature failed', e);
      if (!quiet) _toast('❌ Could not change it: ' + (e && e.message));
    }
  }

  function mount(rootEl) {
    if (!_isFounder() || !rootEl) return;
    _root = rootEl;
    _subscribeRooms();
    _render();
  }

  global.SNXTvLive = {
    setChannel, watch, mount,
    _feature, _unfeature,
    get version() { return VERSION; },
  };

  console.log(LOG, 'module loaded', VERSION);

})(window);
