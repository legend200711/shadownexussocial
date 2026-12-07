/**
 * snx-tv-credit.js — Shadow Nexus TV · Creator credit on profiles
 * Build: SNS-2026-TV-CREDIT-001
 *
 * Adds an "📺 On Shadow Nexus TV" card to a member's profile listing their
 * approved TV content that is currently on a channel, with a Watch button
 * that opens that channel.
 *
 * Reads only (no writes):
 *   /tv_library        where creatorUid == profile uid   (set on approval)
 *   /tv_channel_items  where mediaId in [...]           (is it on air?)
 *   /tv_channels                                         (channel names)
 *
 * Shown only while Shadow Nexus TV is visible to the viewer (the Founder,
 * or everyone once siteSettings/pageVisibility.tv is on).  Hidden on any
 * error, so a profile never breaks because of TV.
 *
 * Public API (window.SNXTvCredit):
 *   renderProfile(uid)  — called by viewProfile() in index.html
 *   watch(channelId)    — open TV on that channel
 *
 * Fully removable: delete this file, its <script> tag, the
 * #snxTvCreditCard container and the one call in viewProfile().
 */

'use strict';

(function (global) {

  const VERSION = 'SNS-2026-TV-CREDIT-001';
  const LOG     = '[SNX-TV-CREDIT]';
  const KIND_ICON = { video: '🎬', audio: '🎵', image: '🖼' };

  let _seq = 0;                 // ignore results for a profile we already left
  let _channelNames = null;     // id → name (cached per session)

  function _fs()  { return global._snxFirestore || {}; }
  function _db()  { return _fs().db; }
  function _card() { return document.getElementById('snxTvCreditCard'); }
  function _esc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function _fmtTime(s) {
    s = Math.round(s || 0);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0');
  }
  function _tvVisible() {
    if (global._snxRole === 'founder') return true;
    const v = global._snxPageVisibilityData;
    return !!(v && v.tv === true);
  }
  function _hide() { const c = _card(); if (c) { c.style.display = 'none'; c.innerHTML = ''; } }

  async function _loadChannelNames() {
    if (_channelNames) return _channelNames;
    const { collection, getDocs } = _fs();
    const snap = await getDocs(collection(_db(), 'tv_channels'));
    const map = {};
    snap.forEach(d => { map[d.id] = (d.data() && d.data().name) || d.id; });
    _channelNames = map;
    return map;
  }

  async function renderProfile(uid) {
    const my = ++_seq;
    _hide();
    try {
      if (!uid || !_tvVisible()) return;
      const fs = _fs();
      if (!fs.getDocs || !_db()) return;

      // 1. Their approved TV media
      const libSnap = await fs.getDocs(fs.query(
        fs.collection(_db(), 'tv_library'), fs.where('creatorUid', '==', uid), fs.limit(50)));
      if (my !== _seq) return;
      const media = [];
      libSnap.forEach(d => media.push({ id: d.id, ...d.data() }));
      if (!media.length) return;

      // 2. Which of them are on a channel right now ('in' takes ≤ 30 values)
      const onAir = {};   // mediaId → [channelId]
      for (let i = 0; i < media.length; i += 30) {
        const ids = media.slice(i, i + 30).map(m => m.id);
        const itSnap = await fs.getDocs(fs.query(
          fs.collection(_db(), 'tv_channel_items'), fs.where('mediaId', 'in', ids)));
        itSnap.forEach(d => {
          const v = d.data();
          (onAir[v.mediaId] = onAir[v.mediaId] || []).includes(v.channelId) || onAir[v.mediaId].push(v.channelId);
        });
      }
      if (my !== _seq) return;
      const live = media.filter(m => onAir[m.id] && onAir[m.id].length)
        .sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
      if (!live.length) return;

      const names = await _loadChannelNames();
      if (my !== _seq) return;

      const c = _card();
      if (!c) return;
      c.innerHTML =
        '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px;">' +
          '<h3 style="margin:0;font-size:14px;color:#00AEEF;text-shadow:0 0 8px rgba(0,174,239,0.35);">📺 On Shadow Nexus TV</h3>' +
          '<span style="font-size:11px;font-weight:800;color:#3ddc84;border:1px solid rgba(61,220,132,.4);border-radius:999px;padding:2px 8px;">TV CREATOR</span>' +
        '</div>' +
        live.map(m => {
          const chs = onAir[m.id];
          const first = chs[0];
          return '<div style="display:flex;align-items:center;gap:10px;padding:8px 0;border-top:1px solid rgba(0,174,239,.12);">' +
            '<div style="font-size:20px;flex:0 0 auto;">' + (KIND_ICON[m.mediaKind] || '🎬') + '</div>' +
            '<div style="flex:1;min-width:0;">' +
              '<div style="font-weight:700;color:#e6f5ff;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + _esc(m.title || 'Untitled') + '</div>' +
              '<div style="font-size:12px;color:#5a8aaa;">' + chs.map(id => _esc(names[id] || id)).join(', ') +
                (Number(m.duration) > 0 ? ' · ' + _fmtTime(m.duration) : '') + '</div>' +
            '</div>' +
            '<button type="button" style="flex:0 0 auto;min-height:36px;padding:6px 12px;border-radius:10px;border:1px solid rgba(0,174,239,.45);background:rgba(0,174,239,.12);color:#8fd8ff;font-weight:700;cursor:pointer;" ' +
              'onclick="window.SNXTvCredit.watch(' + _esc(JSON.stringify(first)) + ')">▶ Watch</button>' +
          '</div>';
        }).join('');
      c.style.display = '';
    } catch (e) {
      console.warn(LOG, 'profile credit unavailable', e && e.message);
      if (my === _seq) _hide();
    }
  }

  /** Open TV on a channel (TV code is lazy-loaded by navTo). */
  function watch(channelId) {
    if (typeof global.navTo !== 'function') return;
    global.navTo('tvPage');
    const t0 = Date.now();
    (function wait() {
      if (global.SNXTv && typeof global.SNXTv.openChannel === 'function') { global.SNXTv.openChannel(channelId); return; }
      if (Date.now() - t0 < 10000) setTimeout(wait, 100);
    })();
  }

  global.SNXTvCredit = { renderProfile, watch, get version() { return VERSION; } };

})(window);
