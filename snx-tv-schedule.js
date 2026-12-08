/**
 * snx-tv-schedule.js — Shadow Nexus TV · Premieres (scheduling)
 * Build: SNS-2026-TV-SCHEDULE-001
 *
 * Founder-only tool in TV Studio → "🗓 Schedule".  A premiere airs one
 * library item on one channel at a fixed date and time, for every viewer
 * at the same moment (snx-tv.js plays it on top of the channel's loop and
 * rejoins the loop when it ends).
 *
 *   /tv_premieres/{id} {
 *     channelId, mediaId, title, startMs, durationSec,
 *     status: 'scheduled', createdBy, createdAt
 *   }
 *   Cancel = delete the doc (viewers switch back to the loop at once).
 *
 * Checks before saving: in the future (max 60 days ahead), the item has a
 * known length, and it does not overlap another premiere on that channel.
 * The creator of the item (if a member) gets a notification.
 *
 * Firestore rules: read for signed-in users, write for the Founder only.
 *
 * Public API (window.SNXTvSchedule):
 *   mount(rootEl) — render the tool into rootEl
 *
 * Does NOT touch: Radio, messaging, profiles, Live.
 * Fully removable: delete this file, its loader / SW entries and the
 * Schedule tab in snx-tv.js (viewers then simply see no premieres).
 */

'use strict';

(function (global) {

  const VERSION      = 'SNS-2026-TV-SCHEDULE-001';
  const COL_SCHEDULE = 'tv_premieres';
  const COL_LIBRARY  = 'tv_library';
  const LOG          = '[SNX-TV-SCHEDULE]';
  const MAX_AHEAD_MS = 60 * 86400000;
  const IMAGE_SEC    = 10;

  let _root   = null;
  let _rows   = [];       // schedule docs (recent + upcoming)
  let _unsub  = null;
  let _lib    = [];       // library items with a known length
  let _busy   = false;
  let _armed  = {};       // id → true after first Cancel tap
  let _tick   = null;

  /* ── helpers ─────────────────────────────────────────────── */

  function _fs()  { return global._snxFirestore || {}; }
  function _db()  { return _fs().db; }
  function _me()  { const a = global.auth || global._snxAuth; return a && a.currentUser; }
  function _isFounder() { return global._snxRole === 'founder'; }
  function _tv()  { return global.SNXTv || {}; }
  function _now() { return typeof _tv()._serverNow === 'function' ? _tv()._serverNow() : Date.now(); }
  function _esc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function _attrJson(v) { return JSON.stringify(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;'); }
  function _fmtTime(s) {
    s = Math.round(s || 0);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0');
  }
  function _when(ms) {
    if (typeof _tv()._fmtClock === 'function') return _tv()._fmtClock(ms);
    return new Date(ms).toLocaleString();
  }
  function _slot(m) {
    if (!m) return null;
    if (m.mediaKind === 'image') return IMAGE_SEC;
    const d = Number(m.duration);
    return isFinite(d) && d > 0 ? d : null;
  }
  function _toast(msg) {
    if (typeof global.toastNotification === 'function') global.toastNotification(msg);
    else console.log(LOG, msg);
  }
  function _status(msg, kind) {
    const el = document.getElementById('snxTvSchStatus');
    if (!el) return;
    el.textContent = msg || '';
    el.style.color = kind === 'err' ? '#ff8080' : kind === 'ok' ? '#3ddc84' : '#8fc4e8';
  }
  function _channels() {
    const list = typeof _tv().getChannels === 'function' ? _tv().getChannels() : [];
    return list.slice().sort((a, b) => (a.order || 0) - (b.order || 0));
  }
  function _chName(id) { const c = _channels().find(x => x.id === id); return (c && c.name) || id; }

  /** "YYYY-MM-DDTHH:MM" in local time, for <input type=datetime-local>. */
  function _localInput(ms) {
    const d = new Date(ms);
    const p = n => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + 'T' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  /* ── data ────────────────────────────────────────────────── */

  function _subscribe() {
    if (_unsub || !_isFounder()) return;
    const { collection, query, where, orderBy, onSnapshot } = _fs();
    if (!onSnapshot) return;
    const since = Date.now() - 86400000;
    const q = query(collection(_db(), COL_SCHEDULE), where('startMs', '>=', since), orderBy('startMs', 'asc'));
    _unsub = onSnapshot(q, snap => {
      const rows = [];
      snap.forEach(d => rows.push({ id: d.id, ...d.data() }));
      rows.sort((a, b) => (Number(a.startMs) || 0) - (Number(b.startMs) || 0));
      _rows = rows;
      _renderList();
    }, err => {
      console.warn(LOG, 'schedule error', err);
      const l = document.getElementById('snxTvSchList');
      if (l) l.innerHTML = '<div style="color:#ff8080;font-size:13px;">Could not load the schedule: ' + _esc(err && err.message) + '</div>';
    });
  }

  async function _loadLibrary() {
    let all = typeof _tv().getLibrary === 'function' ? _tv().getLibrary() : [];
    if (!all.length) {
      try {
        const { collection, getDocs } = _fs();
        const snap = await getDocs(collection(_db(), COL_LIBRARY));
        snap.forEach(d => all.push({ id: d.id, ...d.data() }));
      } catch (e) { console.warn(LOG, 'library load failed', e); }
    }
    _lib = all.filter(m => _slot(m)).sort((a, b) => String(a.title || '').localeCompare(String(b.title || '')));
  }

  /* ── rendering ───────────────────────────────────────────── */

  function _render() {
    if (!_root || !_root.isConnected) return;
    const chans = _channels();
    const start = Math.ceil((Date.now() + 5 * 60000) / (15 * 60000)) * (15 * 60000);   // next quarter hour, ≥ 5 min away
    const label = t => '<label style="display:block;font-size:11px;font-weight:700;color:#5a8aaa;text-transform:uppercase;margin-top:8px;">' + t + '</label>';
    _root.innerHTML =
      '<p style="font-size:12px;color:#5a8aaa;margin:0 0 10px;">A premiere plays one item on a channel at a set time, for every viewer at once. ' +
        'The channel\'s loop keeps running underneath, and viewers return to it when the premiere ends.</p>' +
      '<div style="border:1px solid rgba(0,174,239,.25);border-radius:12px;padding:10px 12px;">' +
        '<div style="font-weight:700;color:#e6f5ff;">⭐ New premiere</div>' +
        label('Channel') +
        '<select id="snxTvSchCh" style="width:100%;margin-top:4px;">' +
          (chans.length ? chans.map(c => '<option value="' + _esc(c.id) + '">' + _esc(c.name || c.id) + '</option>').join('')
                        : '<option value="">No channels yet</option>') +
        '</select>' +
        label('What to play') +
        '<select id="snxTvSchMedia" style="width:100%;margin-top:4px;">' +
          (_lib.length
            ? _lib.map(m => '<option value="' + _esc(m.id) + '">' + _esc((m.title || m.fileName || m.id) + (m.artist ? ' — ' + m.artist : '') + ' (' + _fmtTime(_slot(m)) + ')') + '</option>').join('')
            : '<option value="">No library items with a known length</option>') +
        '</select>' +
        label('Starts (your local time)') +
        '<input id="snxTvSchAt" type="datetime-local" value="' + _localInput(start) + '" style="width:100%;margin-top:4px;box-sizing:border-box;">' +
        label('Title on air (optional)') +
        '<input id="snxTvSchTitle" maxlength="120" placeholder="Uses the item title if empty" style="width:100%;margin-top:4px;box-sizing:border-box;">' +
        '<button class="snx-tv-btn snx-tv-btn-primary" style="width:100%;padding:9px;margin-top:10px;" ' + (_busy ? 'disabled ' : '') +
          'onclick="window.SNXTvSchedule._create()">' + (_busy ? 'Saving…' : 'Schedule premiere') + '</button>' +
        '<div id="snxTvSchStatus" style="font-size:12px;margin-top:6px;min-height:16px;"></div>' +
      '</div>' +
      '<div style="font-weight:700;color:#e6f5ff;margin:14px 0 6px;">🗓 Coming up</div>' +
      '<div id="snxTvSchList"></div>';
    _renderList();
  }

  function _renderList() {
    const el = document.getElementById('snxTvSchList');
    if (!el) return;
    const now = _now();
    const rows = _rows.filter(r => r.status !== 'cancelled' && (Number(r.startMs) + (Number(r.durationSec) || 0) * 1000) > now - 3600000);
    if (!rows.length) { el.innerHTML = '<div style="color:#4a7a9a;font-size:13px;">No premieres scheduled.</div>'; return; }
    el.innerHTML = rows.map(r => {
      const start = Number(r.startMs), end = start + (Number(r.durationSec) || 0) * 1000;
      const state = now >= end ? '<span style="color:#5a8aaa;">Finished</span>'
                  : now >= start ? '<span style="color:#ff5a6e;font-weight:800;">🔴 On air now</span>'
                  : '<span style="color:#ffcf5a;font-weight:700;">⭐ ' + _esc(_when(start)) + '</span>';
      const canCancel = now < end;
      return '<div style="border:1px solid rgba(0,174,239,.18);border-radius:10px;padding:8px 10px;margin-bottom:8px;display:flex;gap:8px;align-items:center;">' +
        '<div style="flex:1;min-width:0;">' +
          '<div style="font-weight:700;color:#e6f5ff;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + _esc(r.title || 'Untitled') + '</div>' +
          '<div style="font-size:12px;color:#8fc4e8;">' + _esc(_chName(r.channelId)) + (r.durationSec ? ' · ' + _fmtTime(r.durationSec) : '') + '</div>' +
          '<div style="font-size:12px;margin-top:2px;">' + state + '</div>' +
        '</div>' +
        (canCancel ? '<button class="snx-tv-btn snx-tv-btn-danger" style="flex:0 0 auto;" onclick="window.SNXTvSchedule._cancel(' + _attrJson(r.id) + ', this)">' +
          (_armed[r.id] ? 'Tap again to cancel' : (now >= start ? 'Stop' : 'Cancel')) + '</button>' : '') +
      '</div>';
    }).join('');
  }

  /* ── actions ─────────────────────────────────────────────── */

  async function _create() {
    if (!_isFounder() || _busy) return;
    const chId  = (document.getElementById('snxTvSchCh') || {}).value || '';
    const media = _lib.find(m => m.id === (document.getElementById('snxTvSchMedia') || {}).value);
    const at    = (document.getElementById('snxTvSchAt') || {}).value || '';
    const tIn   = ((document.getElementById('snxTvSchTitle') || {}).value || '').trim().slice(0, 120);

    if (!chId || !_channels().some(c => c.id === chId)) { _status('Choose a channel.', 'err'); return; }
    if (!media) { _status('Choose something to play.', 'err'); return; }
    const dur = _slot(media);
    if (!dur) { _status('That item has no known length — run "Measure missing media lengths" in Channels first.', 'err'); return; }
    // datetime-local is the Founder's wall clock; convert to the shared clock
    const local = new Date(at).getTime();
    if (!isFinite(local)) { _status('Choose a date and time.', 'err'); return; }
    // Small device/server differences are ignored so the time stays on the
    // minute the Founder picked; a badly wrong device clock is corrected.
    const skew = _now() - Date.now();
    const startMs = Math.abs(skew) < 30000 ? local : Math.round(local + skew);
    if (startMs < _now() + 60000) { _status('Pick a time at least a minute from now.', 'err'); return; }
    if (startMs > _now() + MAX_AHEAD_MS) { _status('Premieres can be scheduled up to 60 days ahead.', 'err'); return; }
    const endMs = startMs + dur * 1000;
    const clash = _rows.find(r => r.channelId === chId && r.status !== 'cancelled' &&
      startMs < Number(r.startMs) + (Number(r.durationSec) || 0) * 1000 && Number(r.startMs) < endMs);
    if (clash) { _status('That overlaps "' + (clash.title || 'another premiere') + '" (' + _when(Number(clash.startMs)) + ') on this channel.', 'err'); return; }

    _busy = true; _render(); _status('Saving…');
    const title = tIn || media.title || media.fileName || 'Untitled';
    try {
      const { collection, addDoc, serverTimestamp } = _fs();
      const me = _me();
      await addDoc(collection(_db(), COL_SCHEDULE), {
        channelId: chId, mediaId: media.id, title,
        startMs, durationSec: dur, status: 'scheduled',
        createdBy: me ? me.uid : '', createdAt: serverTimestamp(),
      });
      _busy = false; _render();
      _status('✓ "' + title + '" premieres on ' + _chName(chId) + ' ' + _when(startMs) + '.', 'ok');
      _notifyCreator(media, '⭐ Your ' + (media.mediaKind === 'audio' ? 'song' : 'video') + ' "' + title + '" will premiere on ' +
        _chName(chId) + ' — ' + new Date(startMs).toUTCString().replace(/:00 GMT$/, ' UTC').replace(/ GMT$/, ' UTC') + '.');
    } catch (e) {
      console.warn(LOG, 'create failed', e);
      _busy = false; _render();
      _status('Could not save: ' + (e && e.message), 'err');
    }
  }

  async function _notifyCreator(media, body) {
    const me = _me();
    const uid = media && media.creatorUid;
    if (!uid || !me || uid === me.uid) return;
    try {
      const { collection, addDoc, serverTimestamp } = _fs();
      const ref = await addDoc(collection(_db(), 'notifications', uid, 'items'), {
        recipientUid: uid, actorUid: me.uid, fromUid: me.uid, type: 'system',
        fromName: 'Shadow Nexus TV', fromAvatar: '', read: false, createdAt: serverTimestamp(), body,
      });
      // Device push (PUSH-001) — background, never blocks scheduling.
      if (ref && typeof global.snxPushSend === 'function') global.snxPushSend(uid, ref.id);
    } catch (e) { console.warn(LOG, 'notify failed', e && e.message); }
  }

  async function _cancel(id, btn) {
    if (!_isFounder()) return;
    if (!_armed[id]) {
      _armed[id] = true;
      if (btn) btn.textContent = 'Tap again to cancel';
      setTimeout(() => { delete _armed[id]; _renderList(); }, 4000);
      return;
    }
    delete _armed[id];
    if (btn) { btn.disabled = true; btn.textContent = 'Cancelling…'; }
    try {
      const { doc, deleteDoc } = _fs();
      await deleteDoc(doc(_db(), COL_SCHEDULE, id));
      _toast('Premiere cancelled.');
    } catch (e) {
      console.warn(LOG, 'cancel failed', e);
      _toast('❌ Could not cancel: ' + (e && e.message));
      _renderList();
    }
  }

  /* ── public ──────────────────────────────────────────────── */

  async function mount(rootEl) {
    if (!_isFounder() || !rootEl) return;
    _root = rootEl;
    _subscribe();
    await _loadLibrary();
    _render();
    if (_tick) clearInterval(_tick);
    _tick = setInterval(() => { if (_root && _root.isConnected) _renderList(); else { clearInterval(_tick); _tick = null; } }, 30000);
  }

  global.SNXTvSchedule = {
    mount,
    _create, _cancel,
    get version() { return VERSION; },
  };

  console.log(LOG, 'module loaded', VERSION);

})(window);
