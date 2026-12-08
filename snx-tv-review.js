/**
 * snx-tv-review.js — Shadow Nexus TV · Founder Approval Studio
 * Build: SNS-2026-TV-MODERATE-001
 *
 * The private review queue for member submissions (tv_submissions).
 * Lives in TV Studio → "📥 Submissions" and is used only by the Founder.
 *
 *   Approve → in ONE atomic batch:
 *               1. new /tv_library doc (with creator credit fields)
 *               2. new /tv_channel_items doc at the end of the chosen channel
 *               3. submission → status 'approved' (+ who/when/where)
 *             then a notification to the member.
 *   Decline → submission → status 'rejected' with a note, then a
 *             notification to the member.
 *
 *   Take off air (approved content, or anything viewers reported) →
 *             removes it from every channel without making viewers
 *             jump, marks the submission 'removed', resolves its reports
 *             and tells the creator.
 *   Delete file → removes a declined / removed submission's file from
 *             storage (Founder-only worker endpoint).
 *   🚩 Reports → viewer reports with type 'tv' (from the 🚩 button on the
 *             TV player); take the content off air or dismiss the report.
 *
 * Only an approval puts content into a broadcast playlist.  Firestore rules
 * make tv_library / tv_channel_items / tv_submissions updates Founder-only,
 * so this module cannot be abused by members even if they load it.
 *
 * Public API (window.SNXTvReview):
 *   mount(rootEl)  — render the queue into rootEl
 *   startBadge()   — keep the "pending" count badge on the studio tab fresh
 *
 * Does NOT touch: TV playback logic, Radio, messaging, profiles, Live.
 * Fully removable: delete this file, its loader / SW entries and the
 * Submissions tab in snx-tv.js.
 */

'use strict';

(function (global) {

  const VERSION      = 'SNS-2026-TV-MODERATE-001';
  const WORKER       = 'https://yellow-term-11e6.nthntjrn.workers.dev';
  const COL_SUBS     = 'tv_submissions';
  const COL_LIBRARY  = 'tv_library';
  const COL_CH_ITEMS = 'tv_channel_items';
  const COL_CHANNELS = 'tv_channels';
  const COL_REPORTS  = 'reports';
  const LOG          = '[SNX-TV-REVIEW]';

  const KIND_LABEL = { clip: '😂 Funny clip', video: '🎬 Video', song: '🎵 Song' };
  const CHANNEL_NAMES = {
    'nexus-live': 'Shadow Nexus Live', 'music': 'Shadow Music TV', 'funny': 'Shadow Funny TV',
    'gaming': 'Shadow Gaming TV', 'creator': 'Shadow Creator TV',
  };
  const QUICK_REASONS = [
    'Video or sound quality is too low',
    'Possible copyright problem (music or video you may not own)',
    'Breaks the community rules',
    'Not a fit for this channel',
  ];

  let _root      = null;
  let _subs      = [];        // all submissions, newest first
  let _unsub     = null;
  let _filter    = 'pending';
  let _channels  = [];        // [{id,name}] from tv_channels
  let _open      = {};        // subId → 'approve' | 'reject' | 'preview'
  let _busy      = {};        // subId → true while writing
  let _reports   = [];        // open TV reports
  let _unsubRep  = null;
  let _libInfo   = {};        // mediaId → tv_library doc (for reports on non-submission media)

  /* ── helpers ─────────────────────────────────────────────── */

  function _fs()   { return global._snxFirestore || {}; }
  function _db()   { return _fs().db; }
  function _auth() { return global.auth || global._snxAuth || null; }
  function _me()   { const a = _auth(); return a && a.currentUser; }
  function _isFounder() { return global._snxRole === 'founder'; }
  function _esc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function _attrJson(v) { return JSON.stringify(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;'); }
  function _ms(v) { return (v && typeof v.toMillis === 'function') ? v.toMillis() : (Number(v) || 0); }
  function _ago(v) {
    const ms = _ms(v); if (!ms) return '';
    const s = Math.max(0, (Date.now() - ms) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return Math.floor(s / 60) + ' min ago';
    if (s < 86400) return Math.floor(s / 3600) + ' h ago';
    return Math.floor(s / 86400) + ' d ago';
  }
  function _fmtTime(s) {
    s = Math.round(s || 0);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0');
  }
  function _fmtBytes(b) { b = Number(b) || 0; return b >= 1024 * 1024 * 1024 ? (b / 1073741824).toFixed(1) + ' GB' : Math.max(1, Math.round(b / 1048576)) + ' MB'; }
  function _safeUrl(u) { return (typeof u === 'string' && u.indexOf(WORKER + '/') === 0) ? u : ''; }
  function _chName(id) {
    const c = _channels.find(x => x.id === id);
    return (c && c.name) || CHANNEL_NAMES[id] || id || '—';
  }
  function _toast(msg) {
    if (typeof global.toastNotification === 'function') global.toastNotification(msg);
    else console.log(LOG, msg);
  }

  /** Measure a remote file's length (Founder's browser). Seconds or null. */
  function _probe(url, kind) {
    return new Promise(resolve => {
      const el = document.createElement(kind === 'audio' ? 'audio' : 'video');
      el.preload = 'metadata'; el.muted = true;
      let done = false;
      const fin = v => { if (done) return; done = true; try { el.removeAttribute('src'); el.load(); } catch (_) {} resolve(v); };
      el.addEventListener('loadedmetadata', () => fin(isFinite(el.duration) && el.duration > 0 ? Math.round(el.duration * 10) / 10 : null));
      el.addEventListener('error', () => fin(null));
      setTimeout(() => fin(null), 20000);
      el.src = url;
    });
  }

  /** Seconds a queue entry takes on the broadcast clock (images: 10 s). */
  function _slot(q) { return q.mediaKind === 'image' ? 10 : Number(q.duration); }

  /** Channel items (sorted) → [{mediaId, mediaKind, duration}] (missing library docs skipped, like the player). */
  async function _queueFor(fs, db, itemDocs) {
    const items = itemDocs.slice().sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
    const queue = [];
    for (const it of items) {
      const m = await fs.getDoc(fs.doc(db, COL_LIBRARY, it.mediaId));
      if (!m.exists()) continue;
      const d = m.data();
      queue.push({ mediaId: it.mediaId, mediaKind: d.mediaKind, duration: d.duration });
    }
    return queue;
  }

  /**
   * Changing a channel's playlist changes its loop length, which would make
   * every viewer jump.  Return a new epoch that keeps the CURRENT moment:
   *   - appending (removeIds empty, appended later): same item, same second
   *   - removing: if the current item stays, same item, same second;
   *               if the current item is the one removed, the next
   *               remaining item starts from its beginning.
   * Returns null if the channel is not on the shared clock or nothing is left.
   */
  async function _epochKeepingNow(fs, db, channelId, itemDocs, removeIds) {
    try {
      const tv = global.SNXTv;
      if (!tv || typeof tv._bcTimeline !== 'function') return null;
      const chSnap = await fs.getDoc(fs.doc(db, COL_CHANNELS, channelId));
      const epoch = chSnap.exists() ? Number(chSnap.data().epochMs) : 0;
      if (!(epoch > 0)) return null;
      const queue = await _queueFor(fs, db, itemDocs);
      const now = typeof tv._serverNow === 'function' ? tv._serverNow() : Date.now();
      const t = tv._bcTimeline(epoch, queue, now);
      if (!t) return null;
      const gone = new Set(removeIds || []);
      const keepIdx = [];
      queue.forEach((q, i) => { if (!gone.has(q.mediaId)) keepIdx.push(i); });
      if (!keepIdx.length) return null;
      let elapsed = 0;
      if (!gone.has(queue[t.idx].mediaId)) {
        for (const i of keepIdx) { if (i >= t.idx) break; elapsed += _slot(queue[i]); }
        elapsed += t.positionSec;
      } else {
        // Start of the next remaining item (wrapping to the first)
        const next = keepIdx.find(i => i > t.idx);
        if (next !== undefined) for (const i of keepIdx) { if (i >= next) break; elapsed += _slot(queue[i]); }
      }
      return Math.floor(now - elapsed * 1000);
    } catch (e) {
      console.warn(LOG, 'clock keep failed', e && e.message);
      return null;
    }
  }

  /* ── data ────────────────────────────────────────────────── */

  function _subscribe() {
    if (_unsub || !_isFounder()) return;
    const { collection, query, orderBy, limit, onSnapshot } = _fs();
    if (!onSnapshot) return;
    const q = query(collection(_db(), COL_SUBS), orderBy('createdAt', 'desc'), limit(300));
    _unsub = onSnapshot(q, snap => {
      const rows = [];
      snap.forEach(d => rows.push({ id: d.id, ...d.data() }));
      rows.sort((a, b) => _ms(b.createdAt) - _ms(a.createdAt));
      _subs = rows;
      _renderBadge();
      _render();
    }, err => {
      console.warn(LOG, 'queue error', err);
      if (_root) _root.innerHTML = '<div style="color:#ff8080;font-size:13px;">Could not load submissions: ' + _esc(err && err.message) + '</div>';
    });
  }

  /** Open viewer reports about TV content (type 'tv', target = tv_library id). */
  function _subscribeReports() {
    if (_unsubRep || !_isFounder()) return;
    const { collection, query, where, limit, onSnapshot } = _fs();
    if (!onSnapshot || !where) return;
    const q = query(collection(_db(), COL_REPORTS), where('type', '==', 'tv'), limit(300));
    _unsubRep = onSnapshot(q, snap => {
      const rows = [];
      snap.forEach(d => { const v = d.data(); if ((v.status || 'open') === 'open') rows.push({ id: d.id, ...v }); });
      rows.sort((a, b) => (Number(b.ts) || 0) - (Number(a.ts) || 0));
      _reports = rows;
      _loadLibInfo();
      _renderBadge();
      _render();
    }, err => { console.warn(LOG, 'reports error', err && err.message); });
  }

  /** Fetch titles for reported media that is not a member submission. */
  async function _loadLibInfo() {
    const fs = _fs();
    const want = [...new Set(_reports.map(r => r.target))].filter(id => id && !_libInfo[id] && !_subForLib(id));
    if (!want.length) return;
    for (const id of want) {
      try {
        const d = await fs.getDoc(fs.doc(_db(), COL_LIBRARY, id));
        _libInfo[id] = d.exists() ? { id, ...d.data() } : { id, missing: true };
      } catch (_) { _libInfo[id] = { id, missing: true }; }
    }
    _render();
  }

  function _subForLib(libId) { return _subs.find(s => s.libraryId && s.libraryId === libId) || null; }

  async function _loadChannels() {
    try {
      const { collection, getDocs } = _fs();
      const snap = await getDocs(collection(_db(), COL_CHANNELS));
      const list = [];
      snap.forEach(d => list.push({ id: d.id, ...d.data() }));
      list.sort((a, b) => (a.order || 0) - (b.order || 0));
      _channels = list.map(c => ({ id: c.id, name: c.name || c.id }));
    } catch (e) { console.warn(LOG, 'channels load failed', e); }
  }

  function _renderBadge() {
    const b = document.getElementById('snxTvReviewBadge');
    if (!b) return;
    const n = _subs.filter(s => s.status === 'pending').length + _reports.length;
    b.textContent = n > 99 ? '99+' : String(n);
    b.style.display = n ? 'inline-block' : 'none';
  }

  /* ── rendering ───────────────────────────────────────────── */

  function _counts() {
    const c = { pending: 0, approved: 0, rejected: 0, removed: 0, reports: _reports.length, all: _subs.length };
    _subs.forEach(s => { if (c[s.status] !== undefined) c[s.status]++; });
    return c;
  }

  function _render() {
    if (!_root || !_root.isConnected) return;
    const c = _counts();
    const chip = (key, label) =>
      '<button class="snx-tv-btn' + (_filter === key ? ' snx-tv-btn-primary' : '') + '" style="padding:6px 10px;font-size:12px;" ' +
      'onclick="window.SNXTvReview._setFilter(\'' + key + '\')">' + label + ' (' + c[key] + ')</button>';

    const rows = _filter === 'reports' ? [] : _subs.filter(s => _filter === 'all' || s.status === _filter);
    const head =
      '<p style="font-size:12px;color:#5a8aaa;margin:0 0 10px;">Member submissions. Nothing goes on air until you approve it. ' +
      'Approving adds it to the end of the channel you choose, credited to the member.</p>' +
      '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px;">' +
        chip('pending', '⏳ Waiting') + chip('reports', '🚩 Reports') + chip('approved', '✅ Approved') +
        chip('rejected', '✖ Declined') + chip('removed', '⛔ Removed') + chip('all', 'All') +
      '</div>';

    const body = _filter === 'reports'
      ? _renderReports()
      : rows.length
      ? rows.map(_renderItem).join('')
      : '<div style="color:#4a7a9a;font-size:13px;padding:10px 2px;">' +
          (_filter === 'pending' ? 'No submissions waiting. 🎉' : 'Nothing here yet.') + '</div>';

    // Keep what the Founder is typing (a new submission can arrive mid-edit)
    const typed = {};
    _root.querySelectorAll('input[id^="snxTvRv"], textarea[id^="snxTvRv"], select[id^="snxTvRv"]').forEach(el => { typed[el.id] = el.value; });
    const focusedId = document.activeElement && document.activeElement.id;
    // Keep any playing preview alive across re-renders
    const keep = {};
    _root.querySelectorAll('[data-preview-id]').forEach(el => { keep[el.dataset.previewId] = el; });
    _root.innerHTML = head + body;
    Object.keys(keep).forEach(id => {
      const slot = _root.querySelector('[data-preview-slot="' + CSS.escape(id) + '"]');
      if (slot && _open[id] === 'preview') { slot.innerHTML = ''; slot.appendChild(keep[id]); }
    });
    Object.keys(typed).forEach(k => { const el = document.getElementById(k); if (el) el.value = typed[k]; });
    if (focusedId && focusedId.indexOf('snxTvRv') === 0) { const f = document.getElementById(focusedId); if (f) f.focus(); }
  }

  function _renderItem(s) {
    const id = s.id, jid = _attrJson(id);
    const who = (s.submitterUsername ? '@' + s.submitterUsername : '') +
                (s.submitterName ? (s.submitterUsername ? ' · ' : '') + s.submitterName : '') || s.submitterUid;
    const status = s.status === 'approved'
      ? '<span style="color:#3ddc84;font-weight:700;">✅ Approved → ' + _esc(_chName(s.approvedChannel)) + '</span>'
      : s.status === 'rejected'
        ? '<span style="color:#ff8080;font-weight:700;">✖ Declined</span>'
      : s.status === 'removed'
        ? '<span style="color:#ff8080;font-weight:700;">⛔ Taken off air</span>'
        : '<span style="color:#c9a227;font-weight:700;">⏳ Waiting</span>';
    const busy = !!_busy[id];
    const mode = _open[id];
    const url  = _safeUrl(s.url);

    let actions = '';
    if (s.status === 'pending') {
      actions =
        '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px;">' +
          '<button class="snx-tv-btn" ' + (url ? '' : 'disabled ') + 'onclick="window.SNXTvReview._toggle(' + jid + ',\'preview\')">' + (mode === 'preview' ? '■ Close preview' : '▶ Preview') + '</button>' +
          '<button class="snx-tv-btn snx-tv-btn-success" ' + (busy ? 'disabled ' : '') + 'onclick="window.SNXTvReview._toggle(' + jid + ',\'approve\')">✅ Approve</button>' +
          '<button class="snx-tv-btn snx-tv-btn-danger" ' + (busy ? 'disabled ' : '') + 'onclick="window.SNXTvReview._toggle(' + jid + ',\'reject\')">✖ Decline</button>' +
        '</div>';
    } else if (url) {
      const canRemove = s.status === 'approved' && s.libraryId;
      const canDelete = (s.status === 'rejected' || s.status === 'removed') && !s.fileDeleted && s.key;
      actions =
        '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px;">' +
          (s.fileDeleted ? '' : '<button class="snx-tv-btn" onclick="window.SNXTvReview._toggle(' + jid + ',\'preview\')">' + (mode === 'preview' ? '■ Close preview' : '▶ Preview') + '</button>') +
          (canRemove ? '<button class="snx-tv-btn snx-tv-btn-danger" ' + (busy ? 'disabled ' : '') + 'onclick="window.SNXTvReview._toggle(' + jid + ',\'remove\')">⛔ Take off air</button>' : '') +
          (canDelete ? '<button class="snx-tv-btn snx-tv-btn-danger" ' + (busy ? 'disabled ' : '') + 'onclick="window.SNXTvReview._deleteFile(' + jid + ', this)">🗑 Delete file</button>' : '') +
        '</div>';
    }

    let panel = '';
    if (mode === 'remove' && s.status === 'approved') {
      panel = _removePanel(id, s.libraryId);
    } else if (mode === 'preview' && url && !s.fileDeleted) {
      panel = '<div data-preview-slot="' + _esc(id) + '" style="margin-top:8px;">' +
        (s.mediaKind === 'audio'
          ? '<audio data-preview-id="' + _esc(id) + '" controls preload="metadata" src="' + _esc(url) + '" style="width:100%;"></audio>'
          : '<video data-preview-id="' + _esc(id) + '" controls playsinline preload="metadata" src="' + _esc(url) + '" style="width:100%;max-height:320px;border-radius:10px;background:#000;"></video>') +
      '</div>';
    } else if (mode === 'approve' && s.status === 'pending') {
      const allowed = s.kind === 'song' ? ['music'] : null;
      const opts = (_channels.length ? _channels : Object.keys(CHANNEL_NAMES).map(k => ({ id: k, name: CHANNEL_NAMES[k] })))
        .filter(c => !allowed || allowed.includes(c.id))
        .map(c => '<option value="' + _esc(c.id) + '"' + (c.id === s.requestedChannel ? ' selected' : '') + '>' + _esc(c.name) + '</option>').join('');
      panel =
        '<div style="margin-top:10px;padding:10px;border:1px solid rgba(61,220,132,.35);border-radius:10px;">' +
          '<label style="font-size:11px;font-weight:700;color:#5a8aaa;text-transform:uppercase;">Channel</label>' +
          '<select id="snxTvRvCh_' + _esc(id) + '" style="width:100%;margin:4px 0 8px;">' + opts + '</select>' +
          '<label style="font-size:11px;font-weight:700;color:#5a8aaa;text-transform:uppercase;">Title on air</label>' +
          '<input id="snxTvRvTitle_' + _esc(id) + '" maxlength="120" value="' + _esc(s.title || '') + '" style="width:100%;margin:4px 0 8px;">' +
          '<label style="font-size:11px;font-weight:700;color:#5a8aaa;text-transform:uppercase;">Message to the creator (optional)</label>' +
          '<input id="snxTvRvNoteA_' + _esc(id) + '" maxlength="300" placeholder="e.g. Love this one!" style="width:100%;margin:4px 0 8px;">' +
          '<button class="snx-tv-btn snx-tv-btn-success" style="width:100%;padding:8px;" ' + (busy ? 'disabled ' : '') +
            'onclick="window.SNXTvReview._approve(' + jid + ')">' + (busy ? 'Approving…' : 'Approve and add to channel') + '</button>' +
        '</div>';
    } else if (mode === 'reject' && s.status === 'pending') {
      panel =
        '<div style="margin-top:10px;padding:10px;border:1px solid rgba(255,107,107,.35);border-radius:10px;">' +
          '<label style="font-size:11px;font-weight:700;color:#5a8aaa;text-transform:uppercase;">Reason (the member will see this)</label>' +
          '<div style="display:flex;flex-direction:column;gap:4px;margin:6px 0;">' +
            QUICK_REASONS.map(r => '<button class="snx-tv-btn" style="text-align:left;font-size:12px;" onclick="window.SNXTvReview._quickReason(' + jid + ',' + _attrJson(r) + ')">' + _esc(r) + '</button>').join('') +
          '</div>' +
          '<textarea id="snxTvRvNoteR_' + _esc(id) + '" maxlength="300" placeholder="Write a short, kind reason" style="width:100%;min-height:60px;box-sizing:border-box;"></textarea>' +
          '<button class="snx-tv-btn snx-tv-btn-danger" style="width:100%;padding:8px;margin-top:6px;" ' + (busy ? 'disabled ' : '') +
            'onclick="window.SNXTvReview._reject(' + jid + ')">' + (busy ? 'Declining…' : 'Decline submission') + '</button>' +
        '</div>';
    }

    return '<div style="border:1px solid rgba(0,174,239,.22);border-radius:12px;padding:10px 12px;margin-bottom:10px;">' +
      '<div style="font-weight:700;color:#e6f5ff;word-break:break-word;">' + _esc(KIND_LABEL[s.kind] || s.kind || '') + ' — ' + _esc(s.title || 'Untitled') + '</div>' +
      '<div style="font-size:12px;color:#8fc4e8;margin-top:3px;">by ' + _esc(who) + '</div>' +
      '<div style="font-size:12px;color:#5a8aaa;margin-top:2px;">Asked for ' + _esc(_chName(s.requestedChannel)) +
        (s.duration ? ' · ' + _fmtTime(s.duration) : '') + (s.fileSize ? ' · ' + _fmtBytes(s.fileSize) : '') +
        ' · ' + _esc(_ago(s.createdAt)) + '</div>' +
      (s.description ? '<div style="font-size:13px;color:#c8e8ff;margin-top:6px;white-space:pre-wrap;word-break:break-word;">' + _esc(s.description) + '</div>' : '') +
      '<div style="font-size:12px;margin-top:6px;">' + status + '</div>' +
      (s.reviewNote ? '<div style="font-size:12px;color:#9bbdd8;margin-top:3px;">Note: ' + _esc(s.reviewNote) + '</div>' : '') +
      (s.removedNote ? '<div style="font-size:12px;color:#ff9b9b;margin-top:3px;">Removed: ' + _esc(s.removedNote) + '</div>' : '') +
      (s.fileDeleted ? '<div style="font-size:12px;color:#5a8aaa;margin-top:3px;">File deleted from storage.</div>' : '') +
      actions + panel +
    '</div>';
  }

  /** "Take off air" form; key = submission id or 'lib:'+mediaId (for reports). */
  function _removePanel(key, libId) {
    const k = _esc(key), jk = _attrJson(key), busy = !!_busy[key];
    return '<div style="margin-top:10px;padding:10px;border:1px solid rgba(255,107,107,.35);border-radius:10px;">' +
      '<div style="font-size:12px;color:#c8e8ff;margin-bottom:6px;">Removes it from every channel right away. Viewers move on to the next item without a jump.</div>' +
      '<label style="font-size:11px;font-weight:700;color:#5a8aaa;text-transform:uppercase;">Reason (the creator will see this)</label>' +
      '<textarea id="snxTvRvNoteX_' + k + '" maxlength="300" placeholder="e.g. Reported by viewers for copyrighted music" style="width:100%;min-height:54px;box-sizing:border-box;margin-top:4px;"></textarea>' +
      '<button class="snx-tv-btn snx-tv-btn-danger" style="width:100%;padding:8px;margin-top:6px;" ' + (busy ? 'disabled ' : '') +
        'onclick="window.SNXTvReview._takeOffAir(' + jk + ',' + _attrJson(libId) + ')">' + (busy ? 'Removing…' : 'Take off air') + '</button>' +
    '</div>';
  }

  /** Open reports grouped by the reported media. */
  function _renderReports() {
    if (!_reports.length) return '<div style="color:#4a7a9a;font-size:13px;padding:10px 2px;">No open reports. 🎉</div>';
    const groups = {};
    _reports.forEach(r => { (groups[r.target || '?'] = groups[r.target || '?'] || []).push(r); });
    return Object.keys(groups).map(libId => {
      const reps = groups[libId];
      const sub = _subForLib(libId);
      const lib = _libInfo[libId];
      const title = (sub && sub.title) || (lib && lib.title) || 'Unknown item';
      const who = sub
        ? (sub.submitterUsername ? '@' + sub.submitterUsername : sub.submitterName || sub.submitterUid)
        : (lib && lib.creatorUsername ? '@' + lib.creatorUsername : 'Founder upload');
      const url = _safeUrl((sub && sub.url) || (lib && lib.url));
      const kind = (sub && sub.mediaKind) || (lib && lib.mediaKind) || 'video';
      const key = 'lib:' + libId, jk = _attrJson(key);
      const mode = _open[key];
      const busy = !!_busy[key];
      const offAir = sub && sub.status === 'removed';
      let panel = '';
      if (mode === 'remove') panel = _removePanel(key, libId);
      else if (mode === 'preview' && url) panel = '<div data-preview-slot="' + _esc(key) + '" style="margin-top:8px;">' +
        (kind === 'audio'
          ? '<audio data-preview-id="' + _esc(key) + '" controls preload="metadata" src="' + _esc(url) + '" style="width:100%;"></audio>'
          : '<video data-preview-id="' + _esc(key) + '" controls playsinline preload="metadata" src="' + _esc(url) + '" style="width:100%;max-height:320px;border-radius:10px;background:#000;"></video>') +
        '</div>';
      return '<div style="border:1px solid rgba(255,107,107,.3);border-radius:12px;padding:10px 12px;margin-bottom:10px;">' +
        '<div style="font-weight:700;color:#e6f5ff;word-break:break-word;">🚩 ' + _esc(title) + '</div>' +
        '<div style="font-size:12px;color:#8fc4e8;margin-top:3px;">by ' + _esc(who) + ' · ' + reps.length + ' open report' + (reps.length > 1 ? 's' : '') +
          (offAir ? ' · <span style="color:#ff8080;">already off air</span>' : '') + (lib && lib.missing ? ' · <span style="color:#ff8080;">no longer in the library</span>' : '') + '</div>' +
        reps.slice(0, 5).map(r =>
          '<div style="font-size:12px;color:#c8e8ff;margin-top:6px;padding-left:8px;border-left:2px solid rgba(255,107,107,.4);word-break:break-word;">' +
            '<b>' + _esc(r.reason || 'other') + '</b> — ' + _esc(r.fromName || 'member') + ' · ' + _esc(_ago(r.ts)) +
            (r.body ? '<div style="color:#9bbdd8;white-space:pre-wrap;">' + _esc(r.body) + '</div>' : '') +
          '</div>').join('') +
        (reps.length > 5 ? '<div style="font-size:12px;color:#5a8aaa;margin-top:4px;">+' + (reps.length - 5) + ' more</div>' : '') +
        '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px;">' +
          (url ? '<button class="snx-tv-btn" onclick="window.SNXTvReview._toggle(' + jk + ',\'preview\')">' + (mode === 'preview' ? '■ Close preview' : '▶ Preview') + '</button>' : '') +
          (offAir || (lib && lib.missing) ? '' : '<button class="snx-tv-btn snx-tv-btn-danger" ' + (busy ? 'disabled ' : '') + 'onclick="window.SNXTvReview._toggle(' + jk + ',\'remove\')">⛔ Take off air</button>') +
          '<button class="snx-tv-btn" ' + (busy ? 'disabled ' : '') + 'onclick="window.SNXTvReview._dismissReports(' + _attrJson(libId) + ')">✔ Dismiss (keep on air)</button>' +
        '</div>' + panel +
      '</div>';
    }).join('');
  }

  /* ── actions ─────────────────────────────────────────────── */

  function _setFilter(f) { _filter = f; _render(); }

  function _toggle(id, mode) {
    _open[id] = _open[id] === mode ? null : mode;
    _render();
    if (_open[id] === 'preview') {
      // Pause anything else playing on the page (TV player, other previews)
      setTimeout(() => {
        const el = _root && _root.querySelector('[data-preview-id="' + CSS.escape(id) + '"]');
        if (!el) return;
        el.addEventListener('play', () => {
          document.querySelectorAll('video, audio').forEach(m => { if (m !== el && !m.paused) { try { m.pause(); } catch (_) {} } });
        });
      }, 0);
    }
  }

  function _quickReason(id, text) {
    const ta = document.getElementById('snxTvRvNoteR_' + id);
    if (ta) ta.value = text;
  }

  async function _notify(s, body) {
    const me = _me();
    if (!s.submitterUid || !me || s.submitterUid === me.uid) return;
    try {
      const { collection, addDoc, serverTimestamp } = _fs();
      const ref = await addDoc(collection(_db(), 'notifications', s.submitterUid, 'items'), {
        recipientUid: s.submitterUid,
        actorUid:     me.uid,
        fromUid:      me.uid,
        type:         'system',
        fromName:     'Shadow Nexus TV',
        fromAvatar:   '',
        read:         false,
        createdAt:    serverTimestamp(),
        body,
      });
      // Device push (PUSH-001) — background, never blocks the review.
      if (ref && typeof global.snxPushSend === 'function') global.snxPushSend(s.submitterUid, ref.id);
    } catch (e) { console.warn(LOG, 'notify failed', e && e.message); }
  }

  async function _approve(id) {
    if (!_isFounder() || _busy[id]) return;
    const s = _subs.find(x => x.id === id);
    if (!s || s.status !== 'pending') return;
    const chSel = document.getElementById('snxTvRvCh_' + id);
    const tIn   = document.getElementById('snxTvRvTitle_' + id);
    const nIn   = document.getElementById('snxTvRvNoteA_' + id);
    const channelId = chSel ? chSel.value : s.requestedChannel;
    const title = ((tIn && tIn.value) || s.title || 'Untitled').trim().slice(0, 120) || 'Untitled';
    const note  = ((nIn && nIn.value) || '').trim().slice(0, 300);
    const url   = _safeUrl(s.url);

    if (!url) { _toast('⚠️ This submission has no valid file.'); return; }
    if (s.kind === 'song' && channelId !== 'music') { _toast('Songs can only go on Shadow Music TV.'); return; }
    if (_channels.length && !_channels.some(c => c.id === channelId)) {
      _toast('⚠️ That channel does not exist yet — run "Set up the 5 network channels" first.');
      return;
    }

    _busy[id] = true; _render();
    try {
      const fs = _fs(), db = _db(), me = _me();

      // Length is needed for the shared broadcast clock
      let duration = Number(s.duration) > 0 ? Number(s.duration) : await _probe(url, s.mediaKind);

      // Next slot at the end of the channel
      const itemsSnap = await fs.getDocs(fs.query(fs.collection(db, COL_CH_ITEMS), fs.where('channelId', '==', channelId)));
      let maxOrder = -1;
      const itemDocs = [];
      itemsSnap.forEach(d => { const v = d.data(); itemDocs.push(v); const o = Number(v.order); if (isFinite(o) && o > maxOrder) maxOrder = o; });
      const keepEpoch = await _epochKeepingNow(fs, db, channelId, itemDocs);

      const libRef  = fs.doc(fs.collection(db, COL_LIBRARY));
      const itemRef = fs.doc(fs.collection(db, COL_CH_ITEMS));
      const creditName = s.submitterUsername ? '@' + s.submitterUsername : (s.submitterName || '');

      const lib = {
        url, key: s.key || '', mediaKind: s.mediaKind === 'audio' ? 'audio' : 'video',
        title, artist: creditName, artworkUrl: '',
        fileName: String(s.key || '').split('/').pop() || '',
        createdAt: Date.now(),
        source: 'submission', submissionId: id, submissionKind: s.kind || '',
        creatorUid: s.submitterUid || '', creatorName: s.submitterName || '',
        creatorUsername: s.submitterUsername || '', creatorAvatar: s.submitterAvatar || '',
      };
      if (duration > 0) lib.duration = duration;

      const batch = fs.writeBatch(db);
      batch.set(libRef, lib);
      batch.set(itemRef, { channelId, mediaId: libRef.id, order: maxOrder + 1, addedAt: Date.now(), source: 'submission' });
      batch.update(fs.doc(db, COL_SUBS, id), {
        status: 'approved', approvedChannel: channelId, libraryId: libRef.id, channelItemId: itemRef.id,
        reviewNote: note, reviewedBy: me ? me.uid : '', reviewedAt: fs.serverTimestamp(),
      });
      if (keepEpoch) batch.update(fs.doc(db, COL_CHANNELS, channelId), { epochMs: keepEpoch });
      await batch.commit();

      _open[id] = null;
      _toast('✅ Approved — "' + title + '" is now on ' + _chName(channelId) + '.');
      if (!(duration > 0)) _toast('⚠️ Could not read its length — run "Measure missing media lengths" in Channels.');
      _notify(s, '📺 Your ' + (s.kind === 'song' ? 'song' : s.kind === 'clip' ? 'clip' : 'video') + ' "' + title +
        '" was approved and is now on ' + _chName(channelId) + '!' + (note ? ' Note from the Founder: ' + note : ''));
    } catch (e) {
      console.warn(LOG, 'approve failed', e);
      _toast('❌ Could not approve: ' + (e && e.message));
    } finally {
      delete _busy[id];
      _render();
    }
  }

  async function _reject(id) {
    if (!_isFounder() || _busy[id]) return;
    const s = _subs.find(x => x.id === id);
    if (!s || s.status !== 'pending') return;
    const ta = document.getElementById('snxTvRvNoteR_' + id);
    const note = ((ta && ta.value) || '').trim().slice(0, 300);
    if (!note) { _toast('Add a short reason so the member knows why.'); if (ta) ta.focus(); return; }

    _busy[id] = true; _render();
    try {
      const fs = _fs(), me = _me();
      await fs.updateDoc(fs.doc(_db(), COL_SUBS, id), {
        status: 'rejected', reviewNote: note, reviewedBy: me ? me.uid : '', reviewedAt: fs.serverTimestamp(),
      });
      _open[id] = null;
      _toast('Declined "' + (s.title || 'Untitled') + '".');
      _notify(s, '📺 Your submission "' + (s.title || 'Untitled') + '" was not accepted for Shadow Nexus TV. Reason: ' + note);
    } catch (e) {
      console.warn(LOG, 'reject failed', e);
      _toast('❌ Could not decline: ' + (e && e.message));
    } finally {
      delete _busy[id];
      _render();
    }
  }

  /**
   * Take a media item off every channel.  key = submission id, or
   * 'lib:'+mediaId when started from a report.
   */
  async function _takeOffAir(key, libId) {
    if (!_isFounder() || _busy[key] || !libId) return;
    const ta = document.getElementById('snxTvRvNoteX_' + key);
    const note = ((ta && ta.value) || '').trim().slice(0, 300);
    if (!note) { _toast('Add a short reason so the creator knows why.'); if (ta) ta.focus(); return; }

    _busy[key] = true; _render();
    try {
      const fs = _fs(), db = _db(), me = _me();
      const sub = _subs.find(x => x.id === key) || _subForLib(libId);
      const lib = _libInfo[libId];

      // Every channel slot that plays this media
      const itSnap = await fs.getDocs(fs.query(fs.collection(db, COL_CH_ITEMS), fs.where('mediaId', '==', libId)));
      const slotIds = [], chans = new Set();
      itSnap.forEach(d => { slotIds.push(d.id); if (d.data().channelId) chans.add(d.data().channelId); });

      // Keep each affected channel's clock steady for viewers
      const epochs = {};
      for (const ch of chans) {
        const all = await fs.getDocs(fs.query(fs.collection(db, COL_CH_ITEMS), fs.where('channelId', '==', ch)));
        const docs = [];
        all.forEach(d => docs.push(d.data()));
        const e = await _epochKeepingNow(fs, db, ch, docs, [libId]);
        if (e) epochs[ch] = e;
      }

      const batch = fs.writeBatch(db);
      slotIds.forEach(id => batch.delete(fs.doc(db, COL_CH_ITEMS, id)));
      Object.keys(epochs).forEach(ch => batch.update(fs.doc(db, COL_CHANNELS, ch), { epochMs: epochs[ch] }));
      if (sub) batch.update(fs.doc(db, COL_SUBS, sub.id), {
        status: 'removed', removedNote: note, removedBy: me ? me.uid : '', removedAt: fs.serverTimestamp(),
      });
      await batch.commit();

      // Reports are moderator-gated separately; never let them undo the removal
      await _closeReports(libId, 'resolved', 'removed');

      _open[key] = null;
      const title = (sub && sub.title) || (lib && lib.title) || 'Untitled';
      _toast('⛔ "' + title + '" is off air' + (slotIds.length ? ' (' + slotIds.length + ' channel slot' + (slotIds.length > 1 ? 's' : '') + ')' : '') + '.');
      const creatorUid = (sub && sub.submitterUid) || (lib && lib.creatorUid) || '';
      if (creatorUid) _notify({ submitterUid: creatorUid },
        '📺 "' + title + '" was taken off Shadow Nexus TV. Reason: ' + note);
    } catch (e) {
      console.warn(LOG, 'take off air failed', e);
      _toast('❌ Could not take it off air: ' + (e && e.message));
    } finally {
      delete _busy[key];
      _render();
    }
  }

  async function _closeReports(libId, status, resolution) {
    const fs = _fs(), me = _me();
    const open = _reports.filter(r => r.target === libId);
    if (!open.length) return 0;
    try {
      const batch = fs.writeBatch(_db());
      open.forEach(r => batch.update(fs.doc(_db(), COL_REPORTS, r.id), {
        status, resolution, resolvedBy: me ? me.uid : '', resolvedAt: Date.now(),
      }));
      await batch.commit();
      return open.length;
    } catch (e) {
      console.warn(LOG, 'report update failed', e && e.message);
      _toast('⚠️ Could not close the reports: ' + (e && e.message));
      return 0;
    }
  }

  async function _dismissReports(libId) {
    if (!_isFounder()) return;
    const key = 'lib:' + libId;
    if (_busy[key]) return;
    _busy[key] = true; _render();
    try {
      const n = await _closeReports(libId, 'dismissed', 'kept');
      if (n) _toast('✔ Dismissed ' + n + ' report' + (n > 1 ? 's' : '') + ' — it stays on air.');
    } finally { delete _busy[key]; _render(); }
  }

  /** Delete a declined / removed submission's file from storage (two taps). */
  async function _deleteFile(id, btn) {
    if (!_isFounder() || _busy[id]) return;
    const s = _subs.find(x => x.id === id);
    if (!s || !(s.status === 'rejected' || s.status === 'removed') || s.fileDeleted || !s.key) return;
    if (btn && btn.dataset.armed !== '1') {
      btn.dataset.armed = '1';
      btn.textContent = 'Tap again to delete for good';
      setTimeout(() => { if (btn.isConnected) { btn.dataset.armed = ''; btn.textContent = '🗑 Delete file'; } }, 4000);
      return;
    }
    _busy[id] = true; _render();
    try {
      const fs = _fs(), db = _db(), me = _me();
      // Never delete a file the Founder has since put back on a channel
      if (s.libraryId) {
        const inUse = await fs.getDocs(fs.query(fs.collection(db, COL_CH_ITEMS), fs.where('mediaId', '==', s.libraryId)));
        if (!inUse.empty) { _toast('⚠️ This file is on a channel again — remove it there first.'); return; }
      }
      const token = await me.getIdToken();
      const res = await fetch(WORKER + '/tv/delete-media', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify({ key: s.key }),
      });
      if (!res.ok) {
        let msg = 'HTTP ' + res.status;
        try { const j = await res.json(); if (j && j.error) msg = j.error; } catch (_) {}
        throw new Error(msg);
      }
      const batch = fs.writeBatch(db);
      batch.update(fs.doc(db, COL_SUBS, id), { fileDeleted: true, fileDeletedAt: fs.serverTimestamp() });
      if (s.libraryId) batch.delete(fs.doc(db, COL_LIBRARY, s.libraryId));
      await batch.commit();
      _toast('🗑 File deleted.');
    } catch (e) {
      console.warn(LOG, 'delete file failed', e);
      _toast('❌ Could not delete the file: ' + (e && e.message));
    } finally {
      delete _busy[id];
      _render();
    }
  }

  /* ── public ──────────────────────────────────────────────── */

  function mount(rootEl) {
    if (!_isFounder() || !rootEl) return;
    _root = rootEl;
    _subscribe();
    _subscribeReports();
    _loadChannels().then(_render);
    _render();
  }

  function startBadge() {
    if (!_isFounder()) return;
    _subscribe();
    _subscribeReports();
  }

  global.SNXTvReview = {
    mount, startBadge,
    _setFilter, _toggle, _approve, _reject, _quickReason,
    _takeOffAir, _dismissReports, _deleteFile, _epochKeepingNow,
    get version() { return VERSION; },
  };

  console.log(LOG, 'module loaded', VERSION);

})(window);
