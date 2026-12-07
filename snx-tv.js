/**
 * snx-tv.js
 * Shadow Nexus Social — 24-Hour TV Network
 * Build: SNS-2026-TV-LIBRARY-001
 *
 * Exposes: window.SNXTv
 *
 * Architecture:
 *   - Channels stored in Firestore /tv_channels/{channelId}
 *   - Central media library in Firestore /tv_library/{mediaId}  (no channelId)
 *   - Channel assignments in Firestore /tv_channel_items/{itemId}
 *       { channelId, mediaId, order, addedAt }
 *   - Legacy /tv_media/{mediaId} docs still played if present (backward compat)
 *   - Playback: builds queue from tv_channel_items → resolves via tv_library
 *   - Uploads via POST /tv/upload-media-library on the Cloudflare Worker
 *   - Founder authentication: window._snxRole === 'founder'
 *
 * Safety:
 *   - Does NOT touch Radio, Live, Shadow Reaper, or any other SNS feature.
 *   - Does NOT create a second Firebase app.
 *   - Does NOT pause/interfere with Feed media (data-snx-media-exempt on TV video).
 *   - Fully removable without affecting anything else.
 */

'use strict';

(function (global) {

  /* ════════════════════════════════════════════════════════════
     CONSTANTS
  ════════════════════════════════════════════════════════════ */

  const BUILD  = 'SNS-2026-TV-QUIET-001';
  const WORKER = 'https://yellow-term-11e6.nthntjrn.workers.dev';
  const LOG    = '[SNX-TV]';

  /* Firestore collection names */
  const COL_CHANNELS     = 'tv_channels';
  const COL_LIBRARY      = 'tv_library';        // central media library
  const COL_CH_ITEMS     = 'tv_channel_items';  // channel ↔ media assignments
  const COL_SCHEDULE     = 'tv_premieres';       // premieres (fixed-time airings)
  const COL_MEDIA_LEGACY = 'tv_media';          // legacy — read-only for backward compat

  /* Media kind → emoji */
  const KIND_ICON = { video: '🎬', audio: '🎵', image: '🖼' };

  /* ════════════════════════════════════════════════════════════
     STATE
  ════════════════════════════════════════════════════════════ */

  let _channels      = [];
  let _activeChannel = null;
  let _mediaQueue    = [];   // resolved media objects for active channel
  let _queueIdx      = 0;
  let _playing       = false;
  let _autoplayBlocked = false;
  let _advanceTimer  = null;   // pending setTimeout handle for image/error queue advance
  let _channelsUnsub   = null;
  let _chItemsUnsub    = null;  // assignment listener for active channel
  let _premUnsub       = null;  // tv_premieres listener for active channel
  let _premieres       = [];    // [{id, startMs, mediaId, item}] upcoming/on-air, sorted
  let _premTimer       = null;  // wakes the player at the next premiere boundary
  let _libraryCache    = {};    // mediaId → media doc (avoids redundant reads)

  /* HUD / playback state */
  // States: 'waiting' | 'loading' | 'playing' | 'paused' | 'blocked' | 'ended' | 'failed'
  let _playState = 'waiting';

  /* ════════════════════════════════════════════════════════════
     PLAYBACK PERSISTENCE  (localStorage — no Firebase ticks)
  ════════════════════════════════════════════════════════════ */

  const PB_KEY              = 'snx_tv_pb';   // localStorage key
  const PB_CHECKPOINT_INTERVAL = 10000;       // save every 10 s while playing
  let _pbCheckpointTimer    = null;            // setInterval handle
  let _restoreSeekPending   = false;           // true while we are waiting to seek
  let _restoreSeekTime      = 0;               // seconds to seek to once metadata loads
  let _lastSaveGeneration   = 0;               // prevents stale async writes

  /** Read the saved checkpoint (or null). */
  function _pbLoad() {
    try {
      const raw = localStorage.getItem(PB_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (_) { return null; }
  }

  /** Persist a checkpoint atomically. generation guards against stale callbacks. */
  function _pbSave(channelId, mediaId, currentTime, playing, duration) {
    const gen = ++_lastSaveGeneration;
    try {
      // Re-check generation after any async gap; for the sync path it is always current.
      if (gen !== _lastSaveGeneration) return;
      const rec = {
        channelId,
        mediaId,
        currentTime: Math.floor(currentTime),
        playing,
        savedAt: Date.now(),
        // duration lets _pbTimeline() know when this item ends so it can advance
        // the virtual station clock while the viewer is away — same principle as
        // Radio's epochMs + _timeline() model.
        duration: (typeof duration === 'number' && duration > 0) ? Math.ceil(duration) : 0,
      };
      localStorage.setItem(PB_KEY, JSON.stringify(rec));
    } catch (_) { /* quota or private-browsing — silently ignore */ }
  }

  /** Capture the current media position and write a checkpoint. */
  function _pbCheckpoint() {
    if (!_activeChannel) return;
    const item = _curItem();
    if (!item) return;
    const mediaEl = item.mediaKind === 'video' ? _getVideoEl() : _getAudioEl();
    if (!mediaEl || !isFinite(mediaEl.currentTime) || mediaEl.currentTime <= 0) return;
    // Include the live duration so the restore can advance the virtual clock.
    const dur = isFinite(mediaEl.duration) ? mediaEl.duration : (item.duration || 0);
    _pbSave(_activeChannel.id, item.id, mediaEl.currentTime, !mediaEl.paused, dur);
  }

  /**
   * Given a saved checkpoint and the current media queue, compute which item
   * the station would be on right now and the correct seek position.
   *
   * This mirrors SNX-Radio's _timeline() model: the station clock kept advancing
   * while the viewer was away, so we calculate the elapsed wall-clock time since
   * the checkpoint and walk forward through the queue accordingly.
   *
   * Returns { idx, positionSec } or null if the checkpoint is unusable.
   */
  function _pbTimeline(saved, queue) {
    if (!saved || !queue || queue.length === 0) return null;

    // Elapsed real-world seconds since we saved the checkpoint
    const elapsedSinceCheckpointMs = Date.now() - (saved.savedAt || 0);
    if (elapsedSinceCheckpointMs < 0) return null;
    const elapsedSec = elapsedSinceCheckpointMs / 1000;

    // Find the item that was playing when we left
    const savedIdx = queue.findIndex(m => m.id === saved.mediaId);
    if (savedIdx === -1) return null;

    // How far were we into that item?
    const posAtLeave = saved.currentTime || 0;

    // If the item's duration is unknown we can still seek to the saved position
    // (we just can't advance past it).  Treat unknown duration as "infinite".
    const dur = saved.duration > 0 ? saved.duration : Infinity;

    // Remaining seconds left in the checkpoint item when we left
    const remainingInItem = dur - posAtLeave;

    if (elapsedSec < remainingInItem) {
      // Still within the same item — just advance the position
      return { idx: savedIdx, positionSec: posAtLeave + elapsedSec };
    }

    // The item finished while we were away.  Walk forward through the queue,
    // consuming each item's duration until we land on the right one.
    // Use only items that have a known positive duration; items without
    // a duration are treated as complete so we skip past them.
    let remaining = elapsedSec - remainingInItem;
    const len = queue.length;

    for (let i = 1; i < len; i++) {
      const itemIdx = (savedIdx + i) % len;
      const item    = queue[itemIdx];
      // Use saved duration for the checkpoint item; fall back to item.duration
      // for subsequent items (these come from the media library records).
      const itemDur = (typeof item.duration === 'number' && item.duration > 0)
        ? item.duration
        : null;

      if (itemDur === null || remaining < itemDur) {
        // Land here
        return { idx: itemIdx, positionSec: itemDur !== null ? remaining : 0 };
      }
      remaining -= itemDur;
    }

    // Wrapped all the way around: start at the beginning of the first item
    return { idx: 0, positionSec: 0 };
  }

  /** Start the periodic checkpoint interval. */
  function _pbStartCheckpoint() {
    _pbStopCheckpoint();
    _pbCheckpointTimer = setInterval(_pbCheckpoint, PB_CHECKPOINT_INTERVAL);
  }

  /** Stop the periodic checkpoint interval. */
  function _pbStopCheckpoint() {
    if (_pbCheckpointTimer !== null) { clearInterval(_pbCheckpointTimer); _pbCheckpointTimer = null; }
  }

  /* ════════════════════════════════════════════════════════════
     SHARED BROADCAST CLOCK  (SNS-2026-TV-NETWORK-001)

     Every viewer computes the SAME position from the same inputs, so a
     channel plays like a real 24/7 station instead of per-device:

       elapsed  = (serverNow − channel.epochMs) mod  Σ item durations
       position = walk the ordered queue until `elapsed` lands in an item

     Inputs:
       - channel.epochMs  — written once by the Founder (network setup)
       - tv_channel_items order + tv_library duration (seconds)
       - serverNow        — local clock corrected by the HTTP Date header

     If a channel has no epoch, or any item's duration is still unknown,
     the old per-device timeline is used instead (nothing breaks).  The
     Founder's client backfills missing durations automatically.
  ════════════════════════════════════════════════════════════ */

  const IMAGE_SLOT_SEC   = 10;     // images stay on screen this long
  const DRIFT_CHECK_MS   = 15000;  // how often a playing viewer re-checks the clock
  const DRIFT_TOLERANCE  = 6;      // seconds of drift tolerated before re-seeking

  /* The five fixed network channels.  IDs are stable so the setup action is
     idempotent — running it twice never creates duplicates. */
  const NETWORK_CHANNELS = [
    { id: 'nexus-live', name: 'Shadow Nexus Live', icon: '🔴', order: 1,
      description: 'The flagship Shadow Nexus channel — the best of the network, around the clock.' },
    { id: 'music',      name: 'Shadow Music TV',   icon: '🎵', order: 2,
      description: 'Music videos and songs from Shadow Nexus artists.' },
    { id: 'funny',      name: 'Shadow Funny TV',   icon: '😂', order: 3,
      description: 'Funny clips submitted by the community.' },
    { id: 'gaming',     name: 'Shadow Gaming TV',  icon: '🎮', order: 4,
      description: 'Gameplay, highlights and gaming creators.' },
    { id: 'creator',    name: 'Shadow Creator TV', icon: '🎬', order: 5,
      description: 'Spotlight on Shadow Nexus creators and their work.' },
  ];

  let _clockOffsetMs     = 0;      // serverNow − Date.now()
  let _clockSyncedAt     = 0;
  let _clockSyncPromise  = null;
  let _restoreSeekMediaId = null;  // broadcast restore targets this media id
  let _driftTimer        = null;
  let _durationBackfilled = {};    // mediaId → true (founder backfill, once per session)

  /** Authoritative "now" in ms (server-corrected). */
  function _serverNow() { return Date.now() + _clockOffsetMs; }

  /**
   * Estimate the server clock from the HTTP Date header of an uncached HEAD
   * request.  HEAD is never handled by the service worker, and cache:no-store
   * guarantees a fresh response.  Resolution is one second, which is plenty
   * for a TV schedule.  Falls back to the device clock on any failure.
   */
  function _syncClock(force) {
    if (!force && _clockSyncPromise && (Date.now() - _clockSyncedAt) < 10 * 60 * 1000) {
      return _clockSyncPromise;
    }
    _clockSyncPromise = new Promise(resolve => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      setTimeout(finish, 3000);
      try {
        const t0 = Date.now();
        fetch('version.json?_tvclock=' + t0, { method: 'HEAD', cache: 'no-store' })
          .then(res => {
            const t1 = Date.now();
            const hdr = res.headers.get('date');
            const srv = hdr ? Date.parse(hdr) : NaN;
            if (isFinite(srv)) {
              // Date header is truncated to the second → add 500 ms on average.
              const off = (srv + 500 + (t1 - t0) / 2) - t1;
              // Ignore absurd values (bad proxy, cached header)
              if (Math.abs(off) < 12 * 3600 * 1000) {
                _clockOffsetMs = off;
                _clockSyncedAt = Date.now();
                console.log(LOG, 'broadcast clock offset', Math.round(off) + 'ms');
              }
            }
            finish();
          })
          .catch(finish);
      } catch (_) { finish(); }
    });
    return _clockSyncPromise;
  }

  /** Slot length in seconds for one queue item, or null if not yet known. */
  function _itemSlotSec(item) {
    if (!item) return null;
    if (item.mediaKind === 'image') return IMAGE_SLOT_SEC;
    const d = Number(item.duration);
    return (isFinite(d) && d > 0) ? d : null;
  }

  /** The broadcast epoch of a channel (ms) or null. */
  function _channelEpoch(ch) {
    if (!ch) return null;
    const e = Number(ch.epochMs);
    return (isFinite(e) && e > 0) ? e : null;
  }

  /**
   * Pure timeline function — same inputs, same answer on every device.
   * Returns { idx, positionSec, slotSec } or null when the channel cannot be
   * broadcast yet (no epoch, empty queue or an item with unknown duration).
   */
  function _bcTimeline(epochMs, queue, nowMs) {
    if (!epochMs || !queue || queue.length === 0) return null;
    let total = 0;
    const slots = [];
    for (const it of queue) {
      const s = _itemSlotSec(it);
      if (s === null) return null;
      slots.push(s);
      total += s;
    }
    if (total <= 0) return null;
    let elapsed = ((nowMs - epochMs) / 1000) % total;
    if (elapsed < 0) elapsed += total;
    for (let i = 0; i < slots.length; i++) {
      if (elapsed < slots[i]) return { idx: i, positionSec: elapsed, slotSec: slots[i] };
      elapsed -= slots[i];
    }
    return { idx: 0, positionSec: 0, slotSec: slots[0] };
  }

  /**
   * Pure: a new epoch for a channel whose playlist changes from oldQueue to
   * newQueue, chosen so viewers do not jump:
   *   - the item on air now keeps playing at the same second, or
   *   - if that item was removed, the next remaining item starts fresh.
   * Queues are [{mediaId, mediaKind, duration}] in play order.
   * Returns null when either queue cannot be timed (unknown durations).
   */
  function _epochForEdit(epochMs, oldQueue, newQueue, nowMs) {
    const t = _bcTimeline(epochMs, oldQueue, nowMs);
    if (!t || !newQueue || !newQueue.length) return null;
    const slots = newQueue.map(_itemSlotSec);
    if (slots.some(x => x === null)) return null;
    const newIdx = id => newQueue.findIndex(q => q.mediaId === id);
    const before = i => { let s = 0; for (let k = 0; k < i; k++) s += slots[k]; return s; };
    let elapsed = 0;
    const curPos = newIdx(oldQueue[t.idx].mediaId);
    if (curPos >= 0) {
      elapsed = before(curPos) + t.positionSec;
    } else {
      // first surviving item after the removed one (wrapping round)
      for (let k = 1; k <= oldQueue.length; k++) {
        const j = newIdx(oldQueue[(t.idx + k) % oldQueue.length].mediaId);
        if (j >= 0) { elapsed = before(j); break; }
      }
    }
    return Math.floor(nowMs - elapsed * 1000);
  }

  /**
   * Founder: the epoch to save together with an edit of a channel's
   * playlist (newMediaIds = the full play order after the edit).
   * null = leave the epoch alone (channel not on the shared clock, or
   * lengths unknown).
   */
  async function _epochKeepingClock(channelId, newMediaIds) {
    try {
      const ch = _channels.find(c => c.id === channelId);
      const epoch = _channelEpoch(ch);
      if (!epoch) return null;
      await _syncClock();
      const snap = await _fsGetDocs(_fsQuery(_fsCollection(COL_CH_ITEMS), _fsWhere('channelId', '==', channelId)));
      const rows = [];
      snap.forEach(d => rows.push(d.data()));
      rows.sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
      const resolve = async id => {
        let m = _libraryCache[id];
        if (!m) {
          try {
            const d = await _fs().getDoc(_fsDoc(COL_LIBRARY, id));
            if (d.exists()) { m = { id: d.id, ...d.data() }; _libraryCache[id] = m; }
          } catch (_) {}
        }
        return m ? { mediaId: id, mediaKind: m.mediaKind, duration: m.duration } : null;
      };
      const oldQ = [], newQ = [];
      for (const r of rows) { const q = await resolve(r.mediaId); if (q) oldQ.push(q); }
      for (const id of newMediaIds) { const q = await resolve(id); if (q) newQ.push(q); }
      return _epochForEdit(epoch, oldQ, newQ, _serverNow());
    } catch (e) {
      console.warn(LOG, 'clock keep failed', e && e.message);
      return null;
    }
  }

  /* ── Premieres (tv_premieres) ────────────────────────────────
     A premiere plays one library item on a channel at a fixed time for
     every viewer.  It sits ON TOP of the channel's loop: while it is on
     air the loop keeps running underneath, and when it ends viewers
     rejoin the loop wherever it is at that moment.               */

  const PREMIERE_IDX = -1;        // _queueIdx while a premiere is on air

  /** The premiere on air at nowMs, as {item, startMs, endMs}, or null. */
  function _premiereAt(nowMs) {
    for (const p of _premieres) {
      const d = _itemSlotSec(p.item);
      if (!d) continue;
      const end = p.startMs + d * 1000;
      if (nowMs >= p.startMs && nowMs < end) return { item: p.item, startMs: p.startMs, endMs: end, id: p.id };
    }
    return null;
  }

  /** The item the player is on (a premiere or a loop item). */
  function _curItem() {
    if (_queueIdx === PREMIERE_IDX) {
      const p = _premiereAt(_serverNow());
      return (p && p.item) || _lastPremiereItem;
    }
    return _mediaQueue[_queueIdx];
  }
  let _lastPremiereItem = null;

  function _subscribePremieres(channelId) {
    if (_premUnsub) { _premUnsub(); _premUnsub = null; }
    _premieres = [];
    _armPremiereTimer();
    let q;
    try { q = _fsQuery(_fsCollection(COL_SCHEDULE), _fsWhere('channelId', '==', channelId)); }
    catch (_) { return; }
    _premUnsub = _fsOnSnapshot(q, async snap => {
      const rows = [];
      snap.forEach(d => { const v = d.data(); if (v.status !== 'cancelled' && Number(v.startMs) > 0 && v.mediaId) rows.push({ id: d.id, ...v }); });
      const list = [];
      for (const r of rows) {
        let m = _libraryCache[r.mediaId];
        if (!m) {
          try {
            const d = await _fs().getDoc(_fsDoc(COL_LIBRARY, r.mediaId));
            if (d.exists()) { m = { id: d.id, ...d.data() }; _libraryCache[r.mediaId] = m; }
          } catch (_) {}
        }
        if (!m) continue;
        const item = { ...m, _premiereId: r.id, title: r.title || m.title };
        const d = _itemSlotSec(item);
        if (d && Number(r.startMs) + d * 1000 < _serverNow() - 60000) continue;  // long over
        list.push({ id: r.id, startMs: Number(r.startMs), mediaId: r.mediaId, item });
      }
      list.sort((a, b) => a.startMs - b.startMs);
      if (!_activeChannel || _activeChannel.id !== channelId) return;
      _premieres = list;
      _armPremiereTimer();
      _renderPremiereBanner();
      // A premiere that is already on air (or one just cancelled) takes effect now
      if (_playing) _driftCheck();
      if (_guideOpen) _renderTvGuide();
    }, err => { console.warn(LOG, 'schedule error', err && err.message); });
  }

  /** Wake the player exactly when the next premiere starts or ends. */
  function _armPremiereTimer() {
    if (_premTimer !== null) { clearTimeout(_premTimer); _premTimer = null; }
    const now = _serverNow();
    let next = Infinity;
    for (const p of _premieres) {
      const d = _itemSlotSec(p.item);
      if (p.startMs > now) next = Math.min(next, p.startMs);
      else if (d && p.startMs + d * 1000 > now) next = Math.min(next, p.startMs + d * 1000);
    }
    if (!isFinite(next)) return;
    const wait = Math.min(next - now + 150, 2147483000);
    _premTimer = setTimeout(() => {
      _premTimer = null;
      if (_playing && !_autoplayBlocked) _driftCheck();
      _renderPremiereBanner();
      _armPremiereTimer();
    }, Math.max(0, wait));
  }

  /** "Premiere in 12 min" / "🔴 PREMIERE" line on the player. */
  function _renderPremiereBanner() {
    const el = _el('snxTvPremiereBanner');
    if (!el) return;
    const now = _serverNow();
    const on = _premiereAt(now);
    const next = _premieres.find(p => p.startMs > now);
    if (on) {
      el.innerHTML = '<span style="color:#ff5a6e;font-weight:800;">🔴 PREMIERE</span> <span>' + _esc(on.item.title || 'Untitled') + '</span>';
      el.style.display = '';
    } else if (next && next.startMs - now < 24 * 3600 * 1000) {
      el.innerHTML = '<span style="color:#ffcf5a;font-weight:800;">⭐ Premiere ' + _esc(_fmtClock(next.startMs)) + '</span> <span>' + _esc(next.item.title || 'Untitled') + '</span>';
      el.style.display = '';
    } else {
      el.style.display = 'none';
      el.innerHTML = '';
    }
  }

  /** Local wall-clock time, e.g. "8:00 PM" (adds the day when not today). */
  function _fmtClock(ms) {
    const d = new Date(ms - _clockOffsetMs);   // show in the viewer's own clock
    const now = new Date();
    const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    if (d.toDateString() === now.toDateString()) return time;
    const tmr = new Date(now.getTime() + 86400000);
    if (d.toDateString() === tmr.toDateString()) return 'tomorrow ' + time;
    return d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' }) + ' ' + time;
  }

  /** Broadcast target for the active channel right now, or null. */
  function _bcTarget() {
    if (!_activeChannel) return null;
    const now = _serverNow();
    const prem = _premiereAt(now);
    if (prem) {
      const slot = _itemSlotSec(prem.item);
      return { idx: PREMIERE_IDX, positionSec: (now - prem.startMs) / 1000, slotSec: slot, item: prem.item };
    }
    return _bcTimeline(_channelEpoch(_activeChannel), _mediaQueue, now);
  }

  /** True when the active channel is running on the shared clock. */
  function _isBroadcasting() { return !!_bcTarget(); }

  /**
   * Point the player at the broadcast position.  Returns true if handled,
   * false if the caller should fall back to the per-device timeline.
   */
  function _bcApplyTarget(reason) {
    const t = _bcTarget();
    if (!t) return false;
    const item = t.idx === PREMIERE_IDX ? t.item : _mediaQueue[t.idx];
    if (!item) return false;
    if (t.idx === PREMIERE_IDX) _lastPremiereItem = item;
    _queueIdx = t.idx;
    _restoreSeekMediaId = item.id;
    // Small positions are not worth a seek (avoids a stall at item start)
    _restoreSeekPending = t.positionSec > 1;
    _restoreSeekTime    = t.positionSec;
    console.log(LOG, 'broadcast', reason || '', '— item:', item.title || item.id,
      'idx:', t.idx, 'pos:', t.positionSec.toFixed(1) + 's');
    return true;
  }

  /** Periodic drift correction while a broadcast channel is playing. */
  function _startDriftCheck() {
    _stopDriftCheck();
    _driftTimer = setInterval(_driftCheck, DRIFT_CHECK_MS);
  }
  function _stopDriftCheck() {
    if (_driftTimer !== null) { clearInterval(_driftTimer); _driftTimer = null; }
  }
  function _driftCheck() {
    if (!_playing || _autoplayBlocked) return;
    const t = _bcTarget();
    if (!t) return;
    const cur = _curItem();
    const want = t.idx === PREMIERE_IDX ? t.item : _mediaQueue[t.idx];
    if (!cur || !want) return;
    if (cur.id !== want.id || (cur._premiereId || '') !== (want._premiereId || '')) {
      // The schedule moved on (or the Founder re-ordered the channel).
      // Stop the old element first so it cannot keep playing underneath or
      // fire a late 'ended' that would skip the new item.
      _stopPlayback();
      _bcApplyTarget('drift: item changed');
      _playItem(_curItem());
      return;
    }
    if (cur.mediaKind === 'image') return;
    const el = cur.mediaKind === 'video' ? _getVideoEl() : _getAudioEl();
    if (!el || el.paused || !isFinite(el.currentTime)) return;
    const drift = el.currentTime - t.positionSec;
    if (Math.abs(drift) > DRIFT_TOLERANCE && t.positionSec < (el.duration || Infinity)) {
      console.log(LOG, 'drift', drift.toFixed(1) + 's — re-syncing to', t.positionSec.toFixed(1) + 's');
      try { el.currentTime = t.positionSec; } catch (_) {}
    }
  }

  /**
   * Measure a media file's duration in seconds without playing it.
   * `src` may be a URL or a File/Blob.  Resolves null on failure/timeout.
   */
  function _probeDuration(src, kind) {
    return new Promise(resolve => {
      if (kind === 'image') { resolve(IMAGE_SLOT_SEC); return; }
      let url = src, revoke = false;
      if (typeof src !== 'string') {
        try { url = URL.createObjectURL(src); revoke = true; } catch (_) { resolve(null); return; }
      }
      const el = document.createElement(kind === 'video' ? 'video' : 'audio');
      el.preload = 'metadata';
      el.muted = true;
      let settled = false;
      const done = v => {
        if (settled) return;
        settled = true;
        try { el.removeAttribute('src'); el.load(); } catch (_) {}
        if (revoke) { try { URL.revokeObjectURL(url); } catch (_) {} }
        resolve(v);
      };
      el.addEventListener('loadedmetadata', () => {
        const d = el.duration;
        done(isFinite(d) && d > 0 ? Math.round(d * 10) / 10 : null);
      });
      el.addEventListener('error', () => done(null));
      setTimeout(() => done(null), 20000);
      el.src = url;
    });
  }

  /**
   * Founder-only: save a measured duration back to the library doc so every
   * viewer's broadcast clock can include this item.  Viewers never write.
   */
  function _backfillDuration(item, seconds) {
    if (!_isFounder() || !item || !item.id || !(seconds > 0)) return;
    if (item._legacy || _durationBackfilled[item.id]) return;
    const known = Number(item.duration);
    if (isFinite(known) && known > 0 && Math.abs(known - seconds) < 1) return;
    _durationBackfilled[item.id] = true;
    const d = Math.round(seconds * 10) / 10;
    _fsUpdateDoc(_fsDoc(COL_LIBRARY, item.id), { duration: d })
      .then(() => {
        item.duration = d;
        if (_libraryCache[item.id]) _libraryCache[item.id].duration = d;
        console.log(LOG, 'duration saved for', item.title || item.id, d + 's');
      })
      .catch(e => console.warn(LOG, 'duration backfill failed', e && e.message));
  }

  /* ════════════════════════════════════════════════════════════
     VIEW STATE  (home | player)
  ════════════════════════════════════════════════════════════ */

  let _tvView        = 'home';    // 'home' | 'player'
  let _guideOpen     = false;     // TV Guide panel open?
  let _allChItemsUnsub = null;    // all-channel-items sub (founder)
  let _allChItemChannelNames = {}; // mediaId → [channelName…]

  /* Studio state */
  let _studioOpen    = false;
  let _studioTab     = 'library';  // 'library' | 'channels'
  let _studioChannel = null;       // channel selected inside channel-content tab
  let _libraryAll    = [];         // all tv_library docs (real-time)
  let _libraryUnsub  = null;
  let _libFilter     = 'all';      // 'all' | 'audio' | 'video' | 'image'
  let _libSearch     = '';
  let _libSelected   = new Set();  // selected mediaIds in library
  let _chContentItems = [];        // tv_channel_items for _studioChannel
  let _chContentUnsub = null;
  let _studioMediaUnsub = null;    // alias kept for legacy cleanup

  /* Preview */
  let _previewOpen = false;

  /* ════════════════════════════════════════════════════════════
     FIREBASE HELPERS — wraps window._snxFirestore (modular v12)
  ════════════════════════════════════════════════════════════ */

  function _fs() { return global._snxFirestore || {}; }

  function _fsCollection(colName) {
    const { db, collection } = _fs();
    return collection(db, colName);
  }

  function _fsDoc(colName, id) {
    const { db, doc } = _fs();
    return doc(db, colName, id);
  }

  function _fsQuery(col, ...constraints) {
    const { query } = _fs();
    return query(col, ...constraints);
  }

  function _fsOrderBy(field, dir) {
    const { orderBy } = _fs();
    return orderBy(field, dir || 'asc');
  }

  function _fsWhere(field, op, val) {
    const { where } = _fs();
    return where(field, op, val);
  }

  async function _fsGetDocs(q) {
    const { getDocs } = _fs();
    return getDocs(q);
  }

  async function _fsSetDoc(ref, data, opts) {
    const { setDoc } = _fs();
    return setDoc(ref, data, opts || {});
  }

  async function _fsUpdateDoc(ref, data) {
    const { updateDoc } = _fs();
    return updateDoc(ref, data);
  }

  async function _fsDeleteDoc(ref) {
    const { deleteDoc } = _fs();
    return deleteDoc(ref);
  }

  async function _fsAddDoc(col, data) {
    const { addDoc } = _fs();
    return addDoc(col, data);
  }

  function _fsOnSnapshot(ref, cb, onErr) {
    const { onSnapshot } = _fs();
    if (onSnapshot) return onSnapshot(ref, cb, onErr || undefined);
    return () => {};
  }

  function _fsServerTimestamp() {
    const { serverTimestamp } = _fs();
    return serverTimestamp ? serverTimestamp() : Date.now();
  }

  /* ════════════════════════════════════════════════════════════
     AUTH HELPERS
  ════════════════════════════════════════════════════════════ */

  function _isFounder() {
    return global._snxRole === 'founder';
  }

  function _getIdToken() {
    const authInst = global.auth || global._snxAuth;
    const user = authInst && authInst.currentUser;
    if (!user) return Promise.reject(new Error('Not authenticated'));
    return user.getIdToken();
  }

  /* ════════════════════════════════════════════════════════════
     DOM HELPERS
  ════════════════════════════════════════════════════════════ */

  function _el(id) { return document.getElementById(id); }
  function _setHtml(id, html) { const e = _el(id); if (e) e.innerHTML = html; }
  function _show(id) { const e = _el(id); if (e) e.style.display = ''; }
  function _hide(id) { const e = _el(id); if (e) e.style.display = 'none'; }

  function _showStatus(id, msg, type) {
    const el = _el(id);
    if (!el) return;
    el.textContent = msg;
    el.className = 'snx-tv-status visible ' + (type || 'info');
    if (type === 'ok') setTimeout(() => el.classList.remove('visible'), 4000);
  }

  function _esc(str) {
    return String(str || '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  /* HTML-attribute-safe JSON: embeds a value inside a double-quoted onclick/onchange
     attribute.  JSON.stringify wraps strings in ", which would break the HTML parser.
     Replacing " with &quot; lets the parser decode it correctly back to ". */
  function _json(val) { return JSON.stringify(val).replace(/"/g, '&quot;'); }

  /* ════════════════════════════════════════════════════════════
     CHANNELS — subscribe & render guide
  ════════════════════════════════════════════════════════════ */

  function _subscribeChannels() {
    if (_channelsUnsub) { _channelsUnsub(); _channelsUnsub = null; }

    const col = _fsCollection(COL_CHANNELS);
    const q   = _fsQuery(col, _fsOrderBy('order', 'asc'));

    _channelsUnsub = _fsOnSnapshot(q, snap => {
      try {
        _channels = [];
        snap.forEach(d => _channels.push({ id: d.id, ...d.data() }));
        _channels.sort((a, b) => (a.order || 0) - (b.order || 0));
        if (_activeChannel) {
          const fresh = _channels.find(c => c.id === _activeChannel.id);
          if (fresh) { _activeChannel = fresh; _liveHook(); }
        }
        _renderGuide();
        _renderHomeChannels();
        _renderStudioChannelList();
        _renderChContentChannelPicker();
        if (_pendingChannelId && _channels.some(c => c.id === _pendingChannelId)) {
          // Opened from outside TV (e.g. a creator's profile) — go to that channel
          const id = _pendingChannelId;
          _pendingChannelId = null;
          _watchChannel(id);
        } else if (!_activeChannel && _channels.length > 0) {
          _selectChannel(_channels[0].id, true);
        }
      } catch (e) {
        console.warn(LOG, 'channels snapshot error', e);
        _showGuideError('Could not load channels.');
      }
    }, err => {
      console.warn(LOG, 'channels snapshot error', err);
      _showGuideError(
        err && err.code === 'permission-denied'
          ? 'Sign in to view channels.'
          : 'Could not load channels. Please refresh.'
      );
    });
  }

  function _showGuideError(msg) {
    const grid = _el('snxTvGuideGrid');
    if (grid) grid.innerHTML = '<div style="color:#3a6a9a;font-size:13px;padding:10px 2px;">' + msg + '</div>';
    const hGrid = _el('snxTvHomeChGrid');
    if (hGrid) hGrid.innerHTML = '<div style="color:#3a6a9a;font-size:13px;padding:10px 2px;">' + msg + '</div>';
  }

  /* ════════════════════════════════════════════════════════════
     CENTRAL MEDIA LIBRARY — subscribe (founder only)
  ════════════════════════════════════════════════════════════ */

  function _subscribeLibrary() {
    if (_libraryUnsub) return; // already subscribed

    const col = _fsCollection(COL_LIBRARY);
    const q   = _fsQuery(col, _fsOrderBy('createdAt', 'desc'));

    _libraryUnsub = _fsOnSnapshot(q, snap => {
      _libraryAll = [];
      snap.forEach(d => {
        const item = { id: d.id, ...d.data() };
        _libraryAll.push(item);
        _libraryCache[item.id] = item; // keep cache fresh
      });
      _renderLibrary();
    }, err => {
      console.warn(LOG, 'library snapshot error', err);
    });
  }

  function _unsubscribeLibrary() {
    if (_libraryUnsub) { _libraryUnsub(); _libraryUnsub = null; }
  }

  /* ════════════════════════════════════════════════════════════
     PLAYBACK — subscribe to channel items, resolve library docs
  ════════════════════════════════════════════════════════════ */

  function _subscribeChannelItems(channelId) {
    if (_chItemsUnsub) { _chItemsUnsub(); _chItemsUnsub = null; }
    _mediaQueue = [];
    _queueIdx   = 0;

    const col = _fsCollection(COL_CH_ITEMS);
    const q   = _fsQuery(col,
      _fsWhere('channelId', '==', channelId),
      _fsOrderBy('order', 'asc')
    );

    _chItemsUnsub = _fsOnSnapshot(q, async snap => {
      try {
        const items = [];
        snap.forEach(d => items.push({ _assignId: d.id, ...d.data() }));
        items.sort((a, b) => (a.order || 0) - (b.order || 0));

        // Resolve each assignment to its full media doc
        const resolved = [];
        for (const item of items) {
          const mediaId = item.mediaId;
          if (!mediaId) continue;
          let media = _libraryCache[mediaId];
          if (!media) {
            // fetch once and cache
            try {
              const { getDoc } = _fs();
              const docSnap = await getDoc(_fsDoc(COL_LIBRARY, mediaId));
              if (docSnap.exists()) {
                media = { id: docSnap.id, ...docSnap.data() };
                _libraryCache[mediaId] = media;
              }
            } catch (_) { /* skip unresolvable */ }
          }
          if (media) {
            resolved.push({ ...media, _assignId: item._assignId, _order: item.order });
          }
        }

        // If no new-style items, try legacy tv_media for backward compat
        if (resolved.length === 0) {
          _subscribeLegacyMedia(channelId);
          return;
        }

        _mediaQueue = resolved;
        _onMediaQueueUpdated();
      } catch (e) {
        console.warn(LOG, 'channel items snapshot error', e);
      }
    }, err => {
      console.warn(LOG, 'channel items error', err);
      // Fall back to legacy collection
      _subscribeLegacyMedia(channelId);
    });
  }

  /* Legacy fallback: reads tv_media where channelId == channelId */
  function _subscribeLegacyMedia(channelId) {
    if (_studioMediaUnsub) { _studioMediaUnsub(); _studioMediaUnsub = null; }

    const col = _fsCollection(COL_MEDIA_LEGACY);
    const q   = _fsQuery(col,
      _fsWhere('channelId', '==', channelId),
      _fsOrderBy('order', 'asc')
    );

    _studioMediaUnsub = _fsOnSnapshot(q, snap => {
      const items = [];
      snap.forEach(d => items.push({ id: d.id, ...d.data(), _legacy: true }));
      items.sort((a, b) => (a.order || 0) - (b.order || 0));
      _mediaQueue = items;
      _onMediaQueueUpdated();
    });
  }

  function _onMediaQueueUpdated() {
    if (_mediaQueue.length === 0) { _showWaiting(); return; }
    _clearWaiting();
    // Nothing plays on the TV home screen — only in the player view
    if (_tvView !== 'player') return;
    if (!_playing) {
      // Shared broadcast clock first — every viewer lands on the same moment.
      if (_bcApplyTarget('join')) { _playItem(_curItem()); return; }
      // Use _pbTimeline() to compute the station's current position accounting
      // for time that passed while the viewer was away — matching Radio's behaviour.
      const saved = _pbLoad();
      if (saved && _activeChannel && saved.channelId === _activeChannel.id) {
        const result = _pbTimeline(saved, _mediaQueue);
        if (result) {
          _queueIdx = result.idx;
          _restoreSeekPending = result.positionSec > 0;
          _restoreSeekTime    = result.positionSec;
          console.log(LOG, 'timeline restore — item:', _curItem().title || _curItem().id,
            'idx:', result.idx, 'pos:', result.positionSec.toFixed(1) + 's');
          _playItem(_curItem());
          return;
        }
      }
      // No valid saved position — start from the beginning as before
      _queueIdx = 0;
      _playItem(_mediaQueue[0]);
    }
  }

  /* ════════════════════════════════════════════════════════════
     CHANNEL SELECTION
  ════════════════════════════════════════════════════════════ */

  function _selectChannel(channelId, _isAutoSelect) {
    const ch = _channels.find(c => c.id === channelId);
    if (!ch) return;

    // If the viewer explicitly picked a different channel, drop any pending restore
    // so we don't carry a stale position across channels.
    if (!_isAutoSelect && _activeChannel && _activeChannel.id !== channelId) {
      _restoreSeekPending = false;
      _restoreSeekTime = 0;
      _restoreSeekMediaId = null;
    }

    _pbStopCheckpoint();
    _stopPlayback();
    _activeChannel = ch;

    document.querySelectorAll('.snx-tv-channel-card').forEach(el => {
      el.classList.toggle('active-channel', el.dataset.chId === channelId);
    });

    const badge = _el('snxTvChannelBadge');
    if (badge) badge.textContent = ch.name;

    _subscribeChannelItems(channelId);
    _subscribePremieres(channelId);
    _liveHook();
  }

  /** Featured live broadcast for the active channel (snx-tv-live.js). */
  function _liveHook() {
    try { if (global.SNXTvLive) global.SNXTvLive.setChannel(_activeChannel); } catch (_) {}
  }

  /* ════════════════════════════════════════════════════════════
     PLAYBACK ENGINE
  ════════════════════════════════════════════════════════════ */

  function _getVideoEl() { return _el('snxTvVideo'); }
  /** True if `el` is the media element the current queue item plays in. */
  function _isCurrentEl(el) {
    const item = _curItem();
    if (!item || !_playing) return false;
    if (item.mediaKind === 'video') return el === _getVideoEl();
    if (item.mediaKind === 'audio') return el === _getAudioEl();
    return false;
  }
  function _getAudioEl() { return _el('snxTvAudio'); }

  function _stopPlayback() {
    _playing = false;
    _stopDriftCheck();
    if (_advanceTimer !== null) { clearTimeout(_advanceTimer); _advanceTimer = null; }
    const vid = _getVideoEl();
    const aud = _getAudioEl();
    if (vid) { try { vid.pause(); vid.removeAttribute('src'); vid.load(); } catch (_) {} }
    if (aud) { try { aud.pause(); aud.removeAttribute('src'); aud.load(); } catch (_) {} }

    // Do NOT disconnect _vizSource here.  Once createMediaElementSource() has
    // been called on the audio element it permanently captures that element's
    // routing through the Web Audio graph.  Disconnecting the source node severs
    // the source→analyser→destination chain; the next createMediaElementSource()
    // call on the same element throws an InvalidStateError (already connected),
    // the catch block nulls _vizSource/_vizAnalyser, and audio is silently
    // routed into the now-disconnected original node — producing silence on
    // every channel switch after the first.
    //
    // Keeping the graph intact is safe: the audio element is paused and its src
    // cleared above, so nothing is routed through the graph until the next
    // _playItem() call sets a new src and calls play().

    _hideVisualizer();
    _setPlayState('waiting');
    _resetHud();
  }

  function _playItem(item) {
    if (!item) { _showWaiting(); return; }
    _playing = true;
    _clearWaiting();
    _resetHud();
    _setPlayState('loading');

    // Clear any restore that was set for a DIFFERENT item — keeps position-to-item
    // matching correct when _advanceQueue() moves to a new track.
    if (_restoreSeekPending) {
      if (_restoreSeekMediaId) {
        // Broadcast restore — valid only for the item the clock pointed at
        if (_restoreSeekMediaId !== item.id) {
          _restoreSeekPending = false;
          _restoreSeekTime = 0;
          _restoreSeekMediaId = null;
        }
      } else {
        const saved = _pbLoad();
        if (!saved || saved.mediaId !== item.id) {
          _restoreSeekPending = false;
          _restoreSeekTime = 0;
        }
      }
    }

    const vid = _getVideoEl();
    const aud = _getAudioEl();

    _renderNowPlaying(item);

    if (item.mediaKind === 'video') {
      _hideVisualizer();
      if (!vid) return;
      vid.style.display = 'block';
      vid.setAttribute('data-snx-media-exempt', '1');
      vid.muted = false;
      vid.src = item.url;
      vid.load();
      console.log(LOG, 'playing video', item.title || item.fileName, item.url);
      _tryPlay(vid);
    } else if (item.mediaKind === 'audio') {
      if (!aud) return;
      if (vid) vid.style.display = 'none';
      aud.muted = false;
      aud.volume = aud.volume > 0 ? aud.volume : 1;
      // crossOrigin must be set BEFORE src — required for createMediaElementSource
      // to receive cross-origin audio data through the Web Audio graph.
      // Without this the browser fetches the file as an opaque non-CORS response
      // and the AudioContext cannot read its decoded audio, producing silence.
      aud.crossOrigin = 'anonymous';
      aud.src = item.url;
      aud.load();
      console.log(LOG, 'playing audio', item.title || item.fileName, item.url);
      _showVisualizer(item);
      _tryPlay(aud);
    } else if (item.mediaKind === 'image') {
      _stopPlayback();
      _playing = true;
      _showImageItem(item);
      _setPlayState('playing');
      let imgMs = IMAGE_SLOT_SEC * 1000;
      if (_restoreSeekPending && _restoreSeekMediaId === item.id) {
        imgMs = Math.max(500, (IMAGE_SLOT_SEC - _restoreSeekTime) * 1000);
      }
      _restoreSeekPending = false;
      _restoreSeekTime = 0;
      _restoreSeekMediaId = null;
      _advanceTimer = setTimeout(_advanceQueue, imgMs);
    }

    if (_isBroadcasting()) _startDriftCheck(); else _stopDriftCheck();
  }

  function _tryPlay(mediaEl) {
    // Resume a suspended AudioContext in a play attempt (may be inside a user gesture)
    if (_vizAudioCtx && _vizAudioCtx.state === 'suspended') {
      _vizAudioCtx.resume().catch(() => {});
    }
    const p = mediaEl.play();
    if (p && typeof p.then === 'function') {
      p.then(() => {
        _autoplayBlocked = false;
        _hidePlayOverlay();
        // state transitions via the 'playing' event listener
      }).catch(err => {
        if (err.name === 'NotAllowedError') {
          _autoplayBlocked = true;
          _setPlayState('blocked');
          _showPlayOverlay();
        } else {
          // Do NOT mute — log the error and show the overlay so the user can retry
          console.warn(LOG, 'play error', err.name, err.message);
          _autoplayBlocked = true;
          _setPlayState('blocked');
          _showPlayOverlay();
        }
      });
    }
  }

  function _advanceQueue() {
    _advanceTimer = null;
    if (!_playing) return;  // guard: ignore stale callbacks after _stopPlayback()
    if (_mediaQueue.length === 0) { _showWaiting(); return; }
    const prevIdx = _queueIdx;
    if (_bcApplyTarget('advance')) {
      // The media element can finish a moment before the clock does (or an
      // item errored).  Never replay the same item — move to the next slot.
      if (_queueIdx === PREMIERE_IDX && prevIdx === PREMIERE_IDX) {
        // The premiere file ended a moment before its slot: rejoin the loop
        const lt = _bcTimeline(_channelEpoch(_activeChannel), _mediaQueue, _serverNow());
        _queueIdx = lt ? lt.idx : 0;
        _restoreSeekMediaId = lt ? _mediaQueue[lt.idx].id : null;
        _restoreSeekPending = !!(lt && lt.positionSec > 1);
        _restoreSeekTime    = lt ? lt.positionSec : 0;
      } else if (_queueIdx === prevIdx && _mediaQueue.length > 1) {
        _queueIdx = (prevIdx + 1) % _mediaQueue.length;
        _restoreSeekPending = false;
        _restoreSeekTime = 0;
        _restoreSeekMediaId = null;
      }
      _playItem(_curItem());
      return;
    }
    _queueIdx = (_queueIdx + 1) % _mediaQueue.length;
    _playItem(_curItem());
  }

  function _showWaiting() {
    _playing = false;
    const vid = _getVideoEl();
    if (vid) vid.style.display = 'none';
    _hideVisualizer();
    _setPlayState('waiting');
    _resetHud();
    const wrap = _el('snxTvPlayerInner');
    if (wrap && !wrap.querySelector('.snx-tv-waiting')) {
      const w = document.createElement('div');
      w.className = 'snx-tv-waiting';
      w.innerHTML =
        '<div class="snx-tv-waiting-icon">📺</div>' +
        '<div class="snx-tv-waiting-text">No content on this channel.<br>' +
        (_isFounder() ? 'Open TV Studio → Media Library to add media.' : 'Check back soon.') +
        '</div>';
      wrap.appendChild(w);
    }
    _renderNowPlaying(null);
  }

  function _clearWaiting() {
    const wrap = _el('snxTvPlayerInner');
    if (!wrap) return;
    const w = wrap.querySelector('.snx-tv-waiting');
    if (w) w.remove();
  }

  function _showImageItem(item) {
    const vid = _getVideoEl();
    if (vid) vid.style.display = 'none';
    _hideVisualizer();
    _clearWaiting();
    const wrap = _el('snxTvPlayerInner');
    if (!wrap) return;
    let img = wrap.querySelector('.snx-tv-image-item');
    if (!img) {
      img = document.createElement('img');
      img.className = 'snx-tv-image-item';
      img.style.cssText = 'width:100%;height:100%;object-fit:contain;display:block;';
      wrap.appendChild(img);
    }
    img.src = item.url;
    img.alt = item.title || 'TV artwork';
  }

  function _clearImageItem() {
    const wrap = _el('snxTvPlayerInner');
    if (!wrap) return;
    const img = wrap.querySelector('.snx-tv-image-item');
    if (img) img.remove();
  }

  /* ════════════════════════════════════════════════════════════
     VISUALIZER
  ════════════════════════════════════════════════════════════ */

  let _vizAudioCtx = null;
  let _vizSource   = null;
  let _vizAnalyser = null;
  let _vizFrame    = null;
  let _vizRunning  = false;

  function _showVisualizer(item) {
    _clearWaiting();
    _clearImageItem();
    const canvas  = _el('snxTvVisualizer');
    const overlay = _el('snxTvVizOverlay');
    if (!canvas) return;

    if (item.artworkUrl) {
      canvas.classList.remove('active');
      const wrap = _el('snxTvPlayerInner');
      if (wrap) {
        let img = wrap.querySelector('.snx-tv-image-item');
        if (!img) {
          img = document.createElement('img');
          img.className = 'snx-tv-image-item';
          img.style.cssText = 'width:100%;height:100%;object-fit:contain;display:block;';
          wrap.appendChild(img);
        }
        img.src = item.artworkUrl;
        img.alt = item.title || 'Album artwork';
      }
    } else {
      canvas.classList.add('active');
    }

    if (overlay) {
      overlay.querySelector('.snx-tv-viz-title').textContent  = item.title  || 'Unknown Track';
      overlay.querySelector('.snx-tv-viz-artist').textContent = item.artist || '';
    }

    _startVizAnimation(canvas);
  }

  function _hideVisualizer() {
    const canvas = _el('snxTvVisualizer');
    if (canvas) canvas.classList.remove('active');
    // Clear the audio caption too — otherwise the last song's title/artist
    // stays on top of the next video.
    const overlay = _el('snxTvVizOverlay');
    if (overlay) {
      const t = overlay.querySelector('.snx-tv-viz-title');
      const a = overlay.querySelector('.snx-tv-viz-artist');
      if (t) t.textContent = '';
      if (a) a.textContent = '';
    }
    _stopVizAnimation();
    _clearImageItem();
  }

  function _startVizAnimation(canvas) {
    if (_vizRunning) return;
    _vizRunning = true;
    const aud = _getAudioEl();
    if (!canvas || !aud) return;

    // Wire up Web Audio only once per audio element lifetime.
    // createMediaElementSource() can only be called once per element per context.
    // _vizSource is preserved across channel switches (never nulled by _stopPlayback),
    // so needsWire is true only on the very first audio track ever played.
    const needsWire = !_vizSource;
    console.log(LOG, 'viz wire check: needsWire=' + needsWire + ' src=' + (!!_vizSource) + ' aud.src=' + (aud.src || '(none)'));
    if (needsWire) {
      try {
        if (!_vizAudioCtx) {
          _vizAudioCtx = new (global.AudioContext || global.webkitAudioContext)();
        }
        // Clean up any orphaned analyser from a failed previous wire
        if (_vizAnalyser) { try { _vizAnalyser.disconnect(); } catch (_) {} _vizAnalyser = null; }

        _vizSource   = _vizAudioCtx.createMediaElementSource(aud);
        _vizAnalyser = _vizAudioCtx.createAnalyser();
        _vizAnalyser.fftSize = 128;
        // source → analyser → destination (speakers).  Both visualizer bars AND
        // audio output flow through this graph.
        _vizSource.connect(_vizAnalyser);
        _vizAnalyser.connect(_vizAudioCtx.destination);
        console.log(LOG, 'Web Audio graph wired. ctx.state=' + _vizAudioCtx.state
          + ' src.mediaElement==aud=' + (_vizSource.mediaElement === aud));
      } catch (e) {
        // createMediaElementSource threw — this should not happen since we no
        // longer null _vizSource, but guard anyway.  Audio still plays via HTML5;
        // visualizer falls back to the sine-wave animation.
        console.warn(LOG, 'AudioContext setup error (visualizer disabled):', e.message);
        _vizSource   = null;
        _vizAnalyser = null;
      }
    }

    // Resume a suspended context (browsers start AudioContext suspended until a
    // user gesture has occurred).
    if (_vizAudioCtx && _vizAudioCtx.state === 'suspended') {
      console.log(LOG, 'AudioContext suspended — resuming...');
      _vizAudioCtx.resume().then(() => {
        console.log(LOG, 'AudioContext resumed; state=' + _vizAudioCtx.state);
      }).catch(err => {
        console.warn(LOG, 'AudioContext resume failed:', err.message);
      });
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) { _vizRunning = false; return; }

    function draw() {
      if (!_vizRunning) return;
      _vizFrame = requestAnimationFrame(draw);
      const W = canvas.width  = canvas.offsetWidth  || 320;
      const H = canvas.height = canvas.offsetHeight || 180;
      ctx.clearRect(0, 0, W, H);
      ctx.fillStyle = '#020812';
      ctx.fillRect(0, 0, W, H);
      if (_vizAnalyser) {
        const data = new Uint8Array(_vizAnalyser.frequencyBinCount);
        _vizAnalyser.getByteFrequencyData(data);
        const barW = W / data.length * 2.5;
        data.forEach((v, i) => {
          const h = (v / 255) * H * 0.85;
          const x = i * (barW + 1);
          const alpha = 0.3 + (v / 255) * 0.7;
          ctx.fillStyle = `rgba(0,${100 + v * 0.6},${200 + v * 0.2},${alpha})`;
          ctx.fillRect(x, H - h, barW, h);
        });
      } else {
        ctx.beginPath();
        ctx.strokeStyle = 'rgba(0,174,239,0.3)';
        ctx.lineWidth = 2;
        const t = Date.now() / 1000;
        for (let x = 0; x < W; x++) {
          const y = H / 2 + Math.sin(x * 0.04 + t * 2) * 20 + Math.sin(x * 0.02 + t) * 10;
          x === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
        }
        ctx.stroke();
      }
    }
    draw();
  }

  function _stopVizAnimation() {
    _vizRunning = false;
    if (_vizFrame) { cancelAnimationFrame(_vizFrame); _vizFrame = null; }
  }

  /* ════════════════════════════════════════════════════════════
     PLAYBACK STATE MACHINE
  ════════════════════════════════════════════════════════════ */

  function _setPlayState(state) {
    _playState = state;
    _updateHudState(state);
    // Update loading overlay
    const loading = _el('snxTvPlayerLoading');
    if (loading) loading.style.display = (state === 'loading') ? 'flex' : 'none';
    // Update hero Live indicator when playback starts/stops
    const heroLive = _el('snxTvHeroLive');
    if (heroLive) heroLive.style.display = (state === 'playing') ? '' : 'none';
  }

  /* ════════════════════════════════════════════════════════════
     HUD — elapsed / progress / duration / remaining
  ════════════════════════════════════════════════════════════ */

  function _fmtTime(secs) {
    if (!isFinite(secs) || isNaN(secs) || secs < 0) return '--:--';
    const s = Math.floor(secs);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const ss = s % 60;
    if (h > 0) {
      return h + ':' + String(m).padStart(2, '0') + ':' + String(ss).padStart(2, '0');
    }
    return String(m).padStart(2, '0') + ':' + String(ss).padStart(2, '0');
  }

  function _resetHud() {
    const el = _el('snxTvHud');
    if (!el) return;
    _el('snxTvHudElapsed')  && (_el('snxTvHudElapsed').textContent  = '00:00');
    _el('snxTvHudDuration') && (_el('snxTvHudDuration').textContent = '--:--');
    _el('snxTvHudRemaining')&& (_el('snxTvHudRemaining').textContent= '');
    const bar = _el('snxTvHudBar');
    if (bar) bar.style.width = '0%';
  }

  function _tickHud(mediaEl) {
    if (!mediaEl) return;
    const cur = mediaEl.currentTime;
    const dur = mediaEl.duration;

    const elEl  = _el('snxTvHudElapsed');
    const durEl = _el('snxTvHudDuration');
    const remEl = _el('snxTvHudRemaining');
    const bar   = _el('snxTvHudBar');

    if (elEl)  elEl.textContent  = _fmtTime(cur);
    if (durEl) durEl.textContent = isFinite(dur) ? _fmtTime(dur) : '--:--';
    if (remEl) {
      const rem = isFinite(dur) ? Math.max(0, dur - cur) : null;
      remEl.textContent = rem !== null ? '-' + _fmtTime(rem) : '';
    }
    if (bar) {
      const pct = (isFinite(dur) && dur > 0) ? Math.min(100, (cur / dur) * 100) : 0;
      bar.style.width = pct + '%';
    }
  }

  function _updateHudState(state) {
    const indicator = _el('snxTvHudState');
    if (!indicator) return;
    const labels = {
      waiting:  '',
      loading:  '⏳',
      playing:  '',      // keep clean when playing
      paused:   '⏸',
      blocked:  '🔇',
      ended:    '',
      failed:   '⚠',
    };
    indicator.textContent = labels[state] || '';
    indicator.title = state;
  }

  /* ════════════════════════════════════════════════════════════
     PLAY OVERLAY  (small, shown only when autoplay is blocked)
  ════════════════════════════════════════════════════════════ */

  function _showPlayOverlay() { const o = _el('snxTvPlayOverlay'); if (o) o.classList.add('visible'); }
  function _hidePlayOverlay() { const o = _el('snxTvPlayOverlay'); if (o) o.classList.remove('visible'); }

  function _onPlayOverlayClick() {
    _hidePlayOverlay();
    _autoplayBlocked = false;

    // Resume suspended AudioContext first (must happen in a genuine user gesture)
    if (_vizAudioCtx && _vizAudioCtx.state === 'suspended') {
      _vizAudioCtx.resume().catch(() => {});
    }

    // Re-compute the authoritative station position at the moment the viewer
    // taps "Enable Sound" — the saved checkpoint may now be stale (time passed
    // since the page loaded or since the autoplay block was first shown).
    if (_activeChannel && _bcApplyTarget('enable-sound')) {
      // handled by the shared clock
    } else if (_activeChannel) {
      const saved = _pbLoad();
      if (saved && saved.channelId === _activeChannel.id) {
        const result = _pbTimeline(saved, _mediaQueue);
        if (result) {
          // Switch to the correct item if the timeline advanced
          if (result.idx !== _queueIdx) {
            _queueIdx = result.idx;
          }
          _restoreSeekPending = result.positionSec > 0;
          _restoreSeekTime    = result.positionSec;
        }
      }
    }

    const item = _curItem();
    if (!item) return;

    // Re-play the current item from scratch so src, load, and play all
    // happen in the user-gesture callback, satisfying autoplay policy.
    _playItem(item);
  }

  /* ════════════════════════════════════════════════════════════
     NOW PLAYING
  ════════════════════════════════════════════════════════════ */

  function _renderNowPlaying(item) {
    const npTitle   = _el('snxTvNpTitle');
    const npSub     = _el('snxTvNpSub');
    const npArt     = _el('snxTvNpArt');
    const npChannel = _el('snxTvNpChannel');

    if (!item) {
      if (npTitle) npTitle.textContent = 'Nothing playing';
      if (npSub)   npSub.textContent   = '';
      if (npArt)   { npArt.innerHTML = '📺'; npArt.style.backgroundImage = ''; }
      if (npChannel && _activeChannel) npChannel.textContent = _activeChannel.name;
      _renderReport(null);
      _updateHomeHero(null);
      return;
    }

    if (npTitle)   npTitle.textContent   = item.title  || item.fileName || 'Untitled';
    // Sub line: "Artist · duration" or just artist or just duration
    if (npSub) {
      const artist   = item.artist || (item.mediaKind === 'video' ? 'Video' : '');
      const durStr   = (item.duration && isFinite(item.duration))
                        ? _fmtTime(item.duration)
                        : '';
      npSub.textContent = [artist, durStr].filter(Boolean).join(' · ');
    }
    if (npChannel && _activeChannel) npChannel.textContent = _activeChannel.name;
    _renderCredit(item);
    _renderReport(item);
    _renderPremiereBanner();
    if (_guideOpen) { try { _renderTvGuide(); } catch (_) {} }
    if (npArt) {
      const art = item.artworkUrl || (_activeChannel && _activeChannel.artworkUrl) || '';
      if (art) {
        npArt.style.backgroundImage = 'url(' + art + ')';
        npArt.innerHTML = '';
      } else {
        npArt.style.backgroundImage = '';
        npArt.innerHTML = KIND_ICON[item.mediaKind] || '🎬';
      }
    }
    _updateHomeHero(item);
  }

  /**
   * Creator credit chip under the title: avatar + "by @username".
   * Tapping it stops TV and opens the creator's profile.
   */
  function _renderCredit(item) {
    const el = _el('snxTvNpCredit');
    if (!el) return;
    if (!item || !item.creatorUid) { el.style.display = 'none'; el.innerHTML = ''; el.onclick = null; return; }
    const handle = item.creatorUsername ? '@' + item.creatorUsername : (item.creatorName || 'a Shadow Nexus creator');
    // Only plain https URLs with no characters that could break out of url("…")
    const av = /^https:\/\/[^\s"'()<>\\]+$/i.test(item.creatorAvatar || '') ? item.creatorAvatar : '';
    el.innerHTML =
      (av
        ? '<span style="width:22px;height:22px;border-radius:50%;flex:0 0 auto;background:#0b2238 center/cover no-repeat;background-image:url(&quot;' + _esc(av) + '&quot;);"></span>'
        : '<span style="width:22px;height:22px;border-radius:50%;flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;background:#0b2238;">👤</span>') +
      '<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">by ' + _esc(handle) + '</span>';
    el.setAttribute('aria-label', 'Open the profile of ' + handle);
    el.style.display = 'inline-flex';
    el.onclick = () => _openCreator(item.creatorUid);
  }

  /** 🚩 Report: opens the site's existing report form (reports, type 'tv'). */
  function _renderReport(item) {
    const el = _el('snxTvNpReport');
    if (!el) return;
    const ok = item && item.id && !item._legacy && typeof global.snxOpenReportModal === 'function';
    el.style.display = ok ? '' : 'none';
    el.onclick = ok ? () => _reportItem(item) : null;
  }

  function _reportItem(item) {
    if (!item || typeof global.snxOpenReportModal !== 'function') return;
    // The report form sits under fullscreen video; leave fullscreen first
    try { if (document.fullscreenElement && document.exitFullscreen) document.exitFullscreen(); } catch (_) {}
    const where = _activeChannel ? ' on ' + (_activeChannel.name || _activeChannel.id) : '';
    global.snxOpenReportModal('tv', item.id, item.creatorUid || '', 'TV: "' + (item.title || 'Untitled') + '"' + where);
  }

  function _openCreator(uid) {
    if (!uid || typeof global.viewProfile !== 'function') return;
    // viewProfile() switches pages directly (not via navTo), so stop TV first
    _pageLeave();
    global.viewProfile(uid);
  }

  /* ════════════════════════════════════════════════════════════
     HOME SCREEN — hero update, channel grid
  ════════════════════════════════════════════════════════════ */

  /** Update the hero area on the home screen when the now-playing item changes. */
  function _updateHomeHero(item) {
    const heroTitle   = _el('snxTvHeroTitle');
    const heroSub     = _el('snxTvHeroSub');
    const heroBg      = _el('snxTvHeroBg');
    const heroLive    = _el('snxTvHeroLive');

    if (!heroTitle) return; // home view not rendered yet

    if (!item || !_activeChannel) {
      if (heroTitle) heroTitle.textContent = 'Shadow Nexus TV';
      if (heroSub)   heroSub.textContent   = 'Select a channel to start watching';
      if (heroBg)    { heroBg.style.backgroundImage = ''; heroBg.removeAttribute('data-art'); }
      if (heroLive)  heroLive.style.display = 'none';
      return;
    }

    heroTitle.textContent = item.title || item.fileName || 'Now Playing';
    const artist = item.artist || '';
    const chName = _activeChannel.name || '';
    const parts  = [chName, artist].filter(Boolean);
    heroSub.textContent = parts.join(' · ') || '';

    const art = item.artworkUrl || _activeChannel.artworkUrl || '';
    if (heroBg && art && art !== heroBg.dataset.art) {
      heroBg.style.backgroundImage = 'url(' + art + ')';
      heroBg.dataset.art = art;
    }

    if (heroLive) heroLive.style.display = (_playState === 'playing') ? '' : 'none';
  }

  /** Render the Live Channels grid on the home screen. */
  function _renderHomeChannels() {
    const grid = _el('snxTvHomeChGrid');
    if (!grid) return;

    if (_channels.length === 0) {
      grid.innerHTML = '<div class="snx-tv-home-empty">No channels available yet.</div>';
      return;
    }

    grid.innerHTML = _channels.map((ch, i) => {
      const isActive   = _activeChannel && _activeChannel.id === ch.id;
      const artStyle   = ch.artworkUrl ? 'style="background-image:url(' + _esc(ch.artworkUrl) + ');"' : '';
      const artContent = ch.artworkUrl ? '' : '<span class="snx-tv-hch-fallback">📺</span>';
      const chNum      = 'CH ' + (ch.order !== undefined ? ch.order + 1 : i + 1);

      // Current item info from active channel queue
      let nowTitle = ch.description || 'Live';
      let progressHtml = '';
      if (isActive && _mediaQueue.length > 0) {
        const cur = _curItem();
        if (cur) {
          nowTitle = cur.title || cur.fileName || 'Now Playing';
          // try to get progress from media element
          const mediaEl = cur.mediaKind === 'video' ? _el('snxTvVideo') : _el('snxTvAudio');
          if (mediaEl && isFinite(mediaEl.duration) && mediaEl.duration > 0) {
            const pct = Math.min(100, (mediaEl.currentTime / mediaEl.duration) * 100);
            progressHtml = '<div class="snx-tv-hch-progress"><div class="snx-tv-hch-bar" style="width:' + pct.toFixed(1) + '%"></div></div>';
          }
        }
      }

      return (
        '<div class="snx-tv-home-ch-card' + (isActive ? ' active' : '') + '" ' +
        'data-ch-id="' + _esc(ch.id) + '" ' +
        'onclick="window.SNXTv.watchChannel(' + _json(ch.id) + ')" ' +
        'role="button" tabindex="0" ' +
        'onkeydown="if(event.key===\'Enter\'||event.key===\' \')window.SNXTv.watchChannel(' + _json(ch.id) + ')">' +
          '<div class="snx-tv-hch-art" ' + artStyle + '>' + artContent + '</div>' +
          '<div class="snx-tv-hch-body">' +
            '<div class="snx-tv-hch-num">' + _esc(chNum) + '</div>' +
            '<div class="snx-tv-hch-name">' + _esc(ch.name) + '</div>' +
            '<div class="snx-tv-hch-now">' + _esc(nowTitle) + '</div>' +
            progressHtml +
          '</div>' +
          (isActive && _playState === 'playing'
            ? '<div class="snx-tv-hch-live"><span class="snx-tv-onair-dot"></span>LIVE</div>'
            : '<div class="snx-tv-hch-watch">Watch</div>') +
        '</div>'
      );
    }).join('');
  }

  /** Render the TV Guide panel (current + upcoming programs for active channel). */
  function _renderTvGuide() {
    const panel = _el('snxTvGuidePanel');
    if (!panel) return;

    if (!_activeChannel) {
      panel.innerHTML = '<div class="snx-tv-guide-empty">Select a channel to see the program guide.</div>';
      return;
    }

    if (_mediaQueue.length === 0) {
      panel.innerHTML = '<div class="snx-tv-guide-empty">No programs scheduled for this channel yet.</div>';
      return;
    }

    const now = Date.now();
    const curItem = _curItem();
    // Clock times from the shared broadcast clock (loop items)
    const loopT = _bcTimeline(_channelEpoch(_activeChannel), _mediaQueue, _serverNow());
    const startAt = {};   // queue idx → server ms when it next starts
    if (loopT) {
      let t = _serverNow() + (loopT.slotSec - loopT.positionSec) * 1000;
      for (let k = 1; k < _mediaQueue.length; k++) {
        const i = (loopT.idx + k) % _mediaQueue.length;
        startAt[i] = t;
        t += (_itemSlotSec(_mediaQueue[i]) || 0) * 1000;
      }
    }
    const onPrem = _premiereAt(_serverNow());
    const premRows = _premieres.filter(p => p.startMs > _serverNow() || (onPrem && onPrem.id === p.id)).slice(0, 5).map(p => {
      const live = onPrem && onPrem.id === p.id;
      const d = _itemSlotSec(p.item);
      return '<div class="snx-tv-guide-row' + (live ? ' current' : '') + '">' +
        '<div class="snx-tv-guide-row-art">⭐</div>' +
        '<div class="snx-tv-guide-row-info">' +
          '<div class="snx-tv-guide-row-title">' + _esc(p.item.title || 'Untitled') + '</div>' +
          '<div class="snx-tv-guide-row-sub">Premiere' + (p.item.artist ? ' · ' + _esc(p.item.artist) : '') + '</div>' +
        '</div>' +
        '<div class="snx-tv-guide-row-meta">' +
          '<span class="snx-tv-guide-time' + (live ? ' now' : '') + '">' + (live ? 'Now' : _esc(_fmtClock(p.startMs))) + '</span>' +
          (d ? '<span class="snx-tv-guide-dur">' + _fmtTime(d) + '</span>' : '') +
        '</div>' +
      '</div>';
    }).join('');

    // Build time-based schedule from active media element position
    let startTimeSec = 0;
    if (curItem) {
      const mediaEl = curItem.mediaKind === 'video' ? _el('snxTvVideo') : _el('snxTvAudio');
      if (mediaEl && isFinite(mediaEl.currentTime)) {
        startTimeSec = -mediaEl.currentTime; // negative = already elapsed
      }
    }

    const rows = _mediaQueue.map((item, idx) => {
      const isCurrent = idx === _queueIdx && !onPrem;
      const dur        = (item.duration && isFinite(item.duration)) ? item.duration : null;
      const durStr     = dur ? _fmtTime(dur) : '';

      // Rough start-time offset from now (seconds)
      let timeLabel = '';
      if (isCurrent) {
        timeLabel = 'Now';
      } else if (dur !== null) {
        // Walk forward from current position
        // (simplified — just show "Next" for first item after current)
        timeLabel = idx === (_queueIdx + 1) % _mediaQueue.length ? 'Next' : 'Up next';
      }
      if (!isCurrent && startAt[idx]) timeLabel = _fmtClock(startAt[idx]);

      let progressHtml = '';
      if (isCurrent) {
        const mediaEl = curItem && (curItem.mediaKind === 'video' ? _el('snxTvVideo') : _el('snxTvAudio'));
        if (mediaEl && isFinite(mediaEl.duration) && mediaEl.duration > 0) {
          const pct = Math.min(100, (mediaEl.currentTime / mediaEl.duration) * 100);
          progressHtml = '<div class="snx-tv-gprog"><div class="snx-tv-gprog-fill" style="width:' + pct.toFixed(1) + '%"></div></div>';
        }
      }

      const artStyle = item.artworkUrl ? 'style="background-image:url(' + _esc(item.artworkUrl) + ');"' : '';
      const artFb    = item.artworkUrl ? '' : (KIND_ICON[item.mediaKind] || '📺');

      return (
        '<div class="snx-tv-guide-row' + (isCurrent ? ' current' : '') + '">' +
          '<div class="snx-tv-guide-row-art" ' + artStyle + '>' + artFb + '</div>' +
          '<div class="snx-tv-guide-row-info">' +
            '<div class="snx-tv-guide-row-title">' + _esc(item.title || item.fileName || 'Untitled') + '</div>' +
            (item.artist ? '<div class="snx-tv-guide-row-sub">' + _esc(item.artist) + '</div>' : '') +
            progressHtml +
          '</div>' +
          '<div class="snx-tv-guide-row-meta">' +
            (timeLabel ? '<span class="snx-tv-guide-time' + (isCurrent ? ' now' : '') + '">' + timeLabel + '</span>' : '') +
            (durStr ? '<span class="snx-tv-guide-dur">' + durStr + '</span>' : '') +
          '</div>' +
        '</div>'
      );
    }).join('');

    panel.innerHTML =
      '<div class="snx-tv-guide-ch-header">' +
        '<span class="snx-tv-guide-ch-name">' + _esc(_activeChannel.name) + '</span>' +
        (_playState === 'playing' ? '<span class="snx-tv-guide-live"><span class="snx-tv-onair-dot"></span>ON AIR</span>' : '') +
      '</div>' +
      (premRows ? '<div class="snx-tv-guide-rows">' + premRows + '</div>' +
        '<div style="font-size:11px;font-weight:800;color:#5a8aaa;letter-spacing:.06em;margin:10px 0 4px;">ON THE LOOP</div>' : '') +
      '<div class="snx-tv-guide-rows">' + rows + '</div>';
  }

  /* ════════════════════════════════════════════════════════════
     TV GUIDE RENDER (public viewers)
  ════════════════════════════════════════════════════════════ */

  function _renderGuide() {
    const grid = _el('snxTvGuideGrid');
    if (!grid) return;

    if (_channels.length === 0) {
      grid.innerHTML =
        '<div style="color:#3a6a9a;font-size:13px;padding:10px 2px;">' +
        (_isFounder() ? 'No channels yet. Open TV Studio to create one.' : 'No channels available.') +
        '</div>';
      return;
    }

    grid.innerHTML = _channels.map((ch, i) => {
      const isActive   = _activeChannel && _activeChannel.id === ch.id;
      const artStyle   = ch.artworkUrl ? 'background-image:url(' + _esc(ch.artworkUrl) + ');' : '';
      const artContent = ch.artworkUrl ? '' : '📺';

      // For active channel, show current program title and progress
      let nowMeta = ch.description || '';
      let progressHtml = '';
      if (isActive && _mediaQueue.length > 0) {
        const cur = _curItem();
        if (cur) {
          nowMeta = cur.title || cur.fileName || ch.description || '';
          const mediaEl = cur.mediaKind === 'video' ? _el('snxTvVideo') : _el('snxTvAudio');
          if (mediaEl && isFinite(mediaEl.duration) && mediaEl.duration > 0) {
            const pct = Math.min(100, (mediaEl.currentTime / mediaEl.duration) * 100);
            progressHtml = '<div class="snx-tv-ch-progress"><div class="snx-tv-ch-prog-fill" style="width:' + pct.toFixed(1) + '%"></div></div>';
          }
        }
      }

      const chNum = 'CH ' + (ch.order !== undefined ? ch.order + 1 : i + 1);

      return (
        '<div class="snx-tv-channel-card' + (isActive ? ' active-channel' : '') + '" ' +
        'data-ch-id="' + _esc(ch.id) + '" ' +
        'onclick="window.SNXTv.selectChannel(' + _json(ch.id) + ')" ' +
        'role="button" tabindex="0" ' +
        'onkeydown="if(event.key===\'Enter\'||event.key===\' \')window.SNXTv.selectChannel(' + _json(ch.id) + ')">' +
          '<div class="snx-tv-ch-art" style="' + artStyle + '">' + artContent + '</div>' +
          '<div class="snx-tv-ch-info">' +
            '<div class="snx-tv-ch-name">' + _esc(ch.name) + '</div>' +
            '<div class="snx-tv-ch-meta">' + _esc(nowMeta) + '</div>' +
            progressHtml +
          '</div>' +
          (isActive && _playState === 'playing'
            ? '<span class="snx-tv-ch-badge playing"><span class="snx-tv-onair-dot"></span>LIVE</span>'
            : '<span class="snx-tv-ch-badge">' + _esc(chNum) + '</span>') +
        '</div>'
      );
    }).join('');

    // Also refresh the TV guide panel if it's open
    if (_guideOpen) _renderTvGuide();
    // Also refresh the home channel grid
    _renderHomeChannels();
  }

  /* ════════════════════════════════════════════════════════════
     VIEW NAVIGATION  (home ↔ player)
  ════════════════════════════════════════════════════════════ */

  function _showHomeView() {
    _tvView = 'home';
    // Leaving the player: stop sound (the broadcast keeps going on the
    // shared clock, so Watch rejoins at the live position)
    if (_playing || _advanceTimer) {
      _pbCheckpoint();
      _pbStopCheckpoint();
      _stopPlayback();
    }
    const hv = _el('snxTvHomeView');
    const pv = _el('snxTvPlayerView');
    if (hv) hv.style.display = '';
    if (pv) pv.style.display = 'none';
    _updateHomeHero(_curItem() || null);
    _renderHomeChannels();
  }

  function _showPlayerView() {
    _tvView = 'player';
    const hv = _el('snxTvHomeView');
    const pv = _el('snxTvPlayerView');
    if (hv) hv.style.display = 'none';
    if (pv) pv.style.display = '';
    // Update player channel label
    const label = _el('snxTvPlayerChLabel');
    if (label && _activeChannel) label.textContent = _activeChannel.name;
    // If a channel is already loaded but not playing (e.g. autoplay blocked), re-join
    if (_activeChannel && _mediaQueue.length > 0 && !_playing) {
      _joinTimeline();
    }
  }

  /**
   * watchChannel — select a channel AND navigate to the player view.
   * Called from the home screen channel cards.
   */
  function _watchChannel(channelId) {
    _selectChannel(channelId, false);
    _showPlayerView();
  }

  /**
   * openChannel — safe entry from outside the TV page (profiles, links).
   * If the channel list has not arrived yet, remember the id and open it as
   * soon as it does (instead of auto-selecting the first channel).
   */
  let _pendingChannelId = null;
  function _openChannel(channelId) {
    if (!channelId) return;
    if (_channels.some(c => c.id === channelId)) { _pendingChannelId = null; _watchChannel(channelId); }
    else _pendingChannelId = channelId;
  }

  /**
   * toggleGuide — show/hide the What's On guide panel.
   */
  function _toggleGuide() {
    _guideOpen = !_guideOpen;
    const drawer = _el('snxTvGuideDrawer');
    if (drawer) drawer.style.display = _guideOpen ? '' : 'none';
    if (_guideOpen) {
      _renderTvGuide();
      // On home view, navigate to player so guide is visible
      if (_tvView === 'home') _showPlayerView();
    }
  }

  /**
   * toggleFullscreen — request/exit fullscreen for the player wrapper.
   */
  function _toggleFullscreen() {
    const wrap = _el('snxTvPlayerWrap');
    if (!wrap) return;
    const doc = global.document;
    const isFs = !!(doc.fullscreenElement || doc.webkitFullscreenElement || doc.mozFullScreenElement);
    if (isFs) {
      (doc.exitFullscreen || doc.webkitExitFullscreen || doc.mozCancelFullScreen).call(doc);
    } else {
      (wrap.requestFullscreen || wrap.webkitRequestFullscreen || wrap.mozRequestFullScreen).call(wrap);
    }
  }

  /* ════════════════════════════════════════════════════════════
     TV STUDIO BAR & PANEL (founder only)
  ════════════════════════════════════════════════════════════ */

  function _showStudioBar() {
    _show('snxTvStudioBar');
    // Also show the player-view studio bar if present
    const pb = _el('snxTvStudioBarPlayer');
    if (pb) pb.style.display = '';
  }
  function _hideStudioBar() {
    _hide('snxTvStudioBar');
    const pb = _el('snxTvStudioBarPlayer');
    if (pb) pb.style.display = 'none';
  }

  function _toggleStudio() {
    _studioOpen = !_studioOpen;
    const panel = _el('snxTvStudioPanel');
    if (panel) panel.classList.toggle('open', _studioOpen);
    // Update toggle buttons in both views
    ['snxTvStudioToggleBtn', 'snxTvStudioToggleBtnPlayer'].forEach(id => {
      const btn = _el(id);
      if (btn) btn.textContent = _studioOpen ? '✕ Close Studio' : '📺 TV Studio';
    });
    if (_studioOpen) {
      _subscribeLibrary();
      _switchStudioTab(_studioTab || 'library');
    }
  }

  function _switchStudioTab(tab) {
    _studioTab = tab;
    document.querySelectorAll('.snx-tv-studio-tab').forEach(el => {
      el.classList.toggle('active', el.dataset.tab === tab);
    });
    document.querySelectorAll('.snx-tv-studio-pane').forEach(el => {
      el.classList.toggle('active', el.dataset.pane === tab);
    });
    if (tab === 'library') _renderLibrary();
    if (tab === 'channels') _renderStudioChannelList();
    if (tab === 'channel-content') _renderChContentChannelPicker();
    if (tab === 'submissions' && global.SNXTvReview) global.SNXTvReview.mount(_el('snxTvReviewRoot'));
    if (tab === 'schedule' && global.SNXTvSchedule) global.SNXTvSchedule.mount(_el('snxTvScheduleRoot'));
    if (tab === 'live' && global.SNXTvLive) global.SNXTvLive.mount(_el('snxTvLiveRoot'));
  }

  /* ════════════════════════════════════════════════════════════
     MEDIA LIBRARY — render
  ════════════════════════════════════════════════════════════ */

  function _filteredLibrary() {
    let items = _libraryAll.slice();
    if (_libFilter !== 'all') {
      items = items.filter(m => m.mediaKind === _libFilter);
    }
    if (_libSearch) {
      const q = _libSearch.toLowerCase();
      items = items.filter(m =>
        (m.title  || '').toLowerCase().includes(q) ||
        (m.artist || '').toLowerCase().includes(q) ||
        (m.fileName || '').toLowerCase().includes(q)
      );
    }
    return items;
  }

  function _renderLibrary() {
    const list = _el('snxTvLibraryList');
    if (!list) return;

    const items = _filteredLibrary();

    if (items.length === 0) {
      list.innerHTML =
        '<li style="color:#4a7a9a;font-size:13px;padding:12px 0;text-align:center;">' +
        (_libraryAll.length === 0
          ? 'No media yet. Use Upload Music/Audio or Upload Video above.'
          : 'No results match your filter or search.') +
        '</li>';
      return;
    }

    list.innerHTML = items.map(m => {
      const sel = _libSelected.has(m.id);
      // Build channel assignment badges
      const chNames = _getChannelsForMedia(m.id);
      const chBadges = chNames.length
        ? chNames.map(n => '<span class="snx-tv-lib-ch-badge">' + _esc(n) + '</span>').join('')
        : '<span style="color:#3a5a7a;font-size:11px;">Not assigned</span>';

      return (
        '<li class="snx-tv-lib-row' + (sel ? ' selected' : '') + '" data-media-id="' + _esc(m.id) + '">' +
          '<label class="snx-tv-lib-check" title="Select">' +
            '<input type="checkbox" ' + (sel ? 'checked' : '') + ' ' +
              'onchange="window.SNXTv.libToggleSelect(' + _json(m.id) + ',this.checked)">' +
          '</label>' +
          '<span class="snx-tv-media-row-icon">' + (KIND_ICON[m.mediaKind] || '📁') + '</span>' +
          '<div class="snx-tv-media-row-info">' +
            '<div class="snx-tv-media-row-title">' + _esc(m.title || m.fileName || 'Untitled') + '</div>' +
            '<div class="snx-tv-media-row-meta">' +
              (m.artist ? _esc(m.artist) + ' · ' : '') +
              _esc(m.mediaKind || '') +
              (m.duration ? ' · ' + _formatDuration(m.duration) : '') +
            '</div>' +
            '<div class="snx-tv-lib-ch-tags">' + chBadges + '</div>' +
          '</div>' +
          '<div class="snx-tv-lib-row-actions">' +
            '<button class="snx-tv-btn snx-tv-btn-xs" ' +
              'onclick="window.SNXTv.libPreview(' + _json(m.id) + ')" title="Preview">▶</button>' +
            '<button class="snx-tv-btn snx-tv-btn-xs snx-tv-btn-primary" ' +
              'onclick="window.SNXTv.libEditTitle(' + _json(m.id) + ')" title="Edit">✏</button>' +
            '<button class="snx-tv-btn snx-tv-btn-xs snx-tv-btn-success" ' +
              'onclick="window.SNXTv.libAddToChannel(' + _json(m.id) + ')" title="Add to Channel">+Ch</button>' +
            '<button class="snx-tv-btn snx-tv-btn-xs snx-tv-btn-danger" ' +
              'onclick="window.SNXTv.libDeleteMedia(' + _json(m.id) + ')" title="Delete from library">🗑</button>' +
          '</div>' +
        '</li>'
      );
    }).join('');

    // Update bulk-action bar
    _renderLibBulkBar();
  }

  function _renderLibBulkBar() {
    const bar = _el('snxTvLibBulkBar');
    if (!bar) return;
    if (_libSelected.size === 0) {
      bar.style.display = 'none';
      return;
    }
    bar.style.display = 'flex';
    const countEl = _el('snxTvLibSelCount');
    if (countEl) countEl.textContent = _libSelected.size + ' selected';
  }

  function _getChannelsForMedia(mediaId) {
    // Scan loaded channel items (all channels) — we keep a global map
    return _allChItemChannelNames[mediaId] || [];
  }

  function _subscribeAllChItems() {
    if (_allChItemsUnsub) return;
    const col = _fsCollection(COL_CH_ITEMS);
    _allChItemsUnsub = _fsOnSnapshot(col, snap => {
      _allChItemChannelNames = {};
      snap.forEach(d => {
        const data = d.data();
        const ch = _channels.find(c => c.id === data.channelId);
        if (!ch) return;
        if (!_allChItemChannelNames[data.mediaId]) _allChItemChannelNames[data.mediaId] = [];
        if (!_allChItemChannelNames[data.mediaId].includes(ch.name)) {
          _allChItemChannelNames[data.mediaId].push(ch.name);
        }
      });
      _renderLibrary(); // refresh badges
    }, () => {});
  }

  function _formatDuration(secs) {
    if (!secs || isNaN(secs)) return '';
    const m = Math.floor(secs / 60);
    const s = Math.floor(secs % 60);
    return m + ':' + String(s).padStart(2, '0');
  }

  /* ── Library: select / deselect ── */

  function _libToggleSelect(mediaId, checked) {
    if (checked) _libSelected.add(mediaId);
    else _libSelected.delete(mediaId);
    _renderLibBulkBar();
  }

  /* ── Library: filter / search ── */

  function _libSetFilter(filter) {
    _libFilter = filter;
    document.querySelectorAll('.snx-tv-lib-filter-btn').forEach(b => {
      b.classList.toggle('active', b.dataset.filter === filter);
    });
    _renderLibrary();
  }

  function _libSetSearch(val) {
    _libSearch = val.trim();
    _renderLibrary();
  }

  /* ── Library: edit title / artist ── */

  function _libEditTitle(mediaId) {
    const m = _libraryAll.find(x => x.id === mediaId);
    if (!m) return;
    const newTitle = prompt('Edit title:', m.title || '');
    if (newTitle === null) return;
    const newArtist = prompt('Edit artist:', m.artist || '');
    if (newArtist === null) return;
    _fsUpdateDoc(_fsDoc(COL_LIBRARY, mediaId), {
      title:  newTitle.trim().slice(0, 200),
      artist: newArtist.trim().slice(0, 200),
    }).catch(e => alert('Update failed: ' + e.message));
  }

  /* ── Library: preview ── */

  function _libPreview(mediaId) {
    const m = _libraryAll.find(x => x.id === mediaId);
    if (!m || !m.url) return;

    const overlay = _el('snxTvPreviewOverlay');
    if (!overlay) return;

    overlay.style.display = 'flex';
    _previewOpen = true;

    const title = _el('snxTvPreviewTitle');
    const body  = _el('snxTvPreviewBody');
    if (title) title.textContent = m.title || m.fileName || 'Preview';
    if (body) {
      if (m.mediaKind === 'video') {
        body.innerHTML = '<video src="' + _esc(m.url) + '" controls autoplay style="width:100%;max-height:60vh;"></video>';
      } else if (m.mediaKind === 'audio') {
        body.innerHTML =
          (m.artworkUrl ? '<img src="' + _esc(m.artworkUrl) + '" style="width:100%;max-height:200px;object-fit:contain;margin-bottom:10px;">' : '') +
          '<audio src="' + _esc(m.url) + '" controls autoplay style="width:100%;"></audio>';
      } else {
        body.innerHTML = '<img src="' + _esc(m.url) + '" style="width:100%;max-height:60vh;object-fit:contain;">';
      }
    }
  }

  function _closePreview() {
    const overlay = _el('snxTvPreviewOverlay');
    if (overlay) {
      overlay.style.display = 'none';
      const body = _el('snxTvPreviewBody');
      if (body) body.innerHTML = '';
    }
    _previewOpen = false;
  }

  /* ── Library: delete ── */

  function _libDeleteMedia(mediaId) {
    const m = _libraryAll.find(x => x.id === mediaId);
    if (!m) return;
    // Check if still assigned to any channel
    const assigned = _allChItemChannelNames[mediaId] || [];
    const msg = assigned.length
      ? 'This media is currently assigned to: ' + assigned.join(', ') + '.\n\nDeleting it from the library will NOT remove the file from storage, but it will disappear from those channels.\n\nContinue?'
      : 'Delete "' + (m.title || m.fileName || 'this item') + '" from the library? The R2 file is kept in storage.';
    if (!confirm(msg)) return;
    _fsDeleteDoc(_fsDoc(COL_LIBRARY, mediaId))
      .then(() => {
        _libSelected.delete(mediaId);
        _renderLibBulkBar();
      })
      .catch(e => alert('Delete failed: ' + e.message));
  }

  /* ── Library: Add to Channel (single item) ── */

  function _libAddToChannel(mediaId) {
    _libSelected.clear();
    _libSelected.add(mediaId);
    _openAddToChannelDialog([mediaId]);
  }

  /* ── Library: Bulk Add to Channel ── */

  function _libBulkAddToChannel() {
    if (_libSelected.size === 0) return;
    _openAddToChannelDialog(Array.from(_libSelected));
  }

  /* ── Add to Channel dialog ── */

  function _openAddToChannelDialog(mediaIds) {
    if (_channels.length === 0) { alert('No channels exist yet. Create a channel first.'); return; }

    const overlay = _el('snxTvAssignOverlay');
    if (!overlay) return;
    overlay.style.display = 'flex';

    const list = _el('snxTvAssignChList');
    if (list) {
      list.innerHTML = _channels.map(ch => (
        '<label class="snx-tv-assign-ch-label">' +
          '<input type="checkbox" value="' + _esc(ch.id) + '"> ' +
          '<span>' + _esc(ch.name) + '</span>' +
        '</label>'
      )).join('');
    }

    const confirmBtn = _el('snxTvAssignConfirmBtn');
    if (confirmBtn) {
      confirmBtn.onclick = () => _confirmAddToChannel(mediaIds);
    }

    const cancelBtn = _el('snxTvAssignCancelBtn');
    if (cancelBtn) {
      cancelBtn.onclick = _closeAssignDialog;
    }

    const countEl = _el('snxTvAssignMediaCount');
    if (countEl) countEl.textContent = mediaIds.length + ' item' + (mediaIds.length > 1 ? 's' : '');
  }

  function _closeAssignDialog() {
    const overlay = _el('snxTvAssignOverlay');
    if (overlay) overlay.style.display = 'none';
  }

  async function _confirmAddToChannel(mediaIds) {
    const list  = _el('snxTvAssignChList');
    const status = _el('snxTvAssignStatus');
    if (!list) return;

    const checked = Array.from(list.querySelectorAll('input[type=checkbox]:checked')).map(el => el.value);
    if (checked.length === 0) {
      if (status) { status.textContent = 'Select at least one channel.'; status.style.color = '#ff6655'; }
      return;
    }

    if (status) { status.textContent = 'Assigning…'; status.style.color = '#00AEEF'; }

    let added = 0;
    let dupes  = 0;

    for (const channelId of checked) {
      // Get existing assignments for this channel to check order + duplicates
      let maxOrder = -1;
      try {
        const col = _fsCollection(COL_CH_ITEMS);
        const q   = _fsQuery(col, _fsWhere('channelId', '==', channelId), _fsOrderBy('order', 'desc'));
        const snap = await _fsGetDocs(q);
        snap.forEach(d => {
          const ord = d.data().order || 0;
          if (ord > maxOrder) maxOrder = ord;
        });
        // Build set of already-assigned mediaIds for duplicate check
        const assignedSet = new Set();
        const playOrder = [];
        snap.forEach(d => { assignedSet.add(d.data().mediaId); playOrder.push(d.data()); });
        playOrder.sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
        const newIds = playOrder.map(x => x.mediaId);

        const toAdd = [];
        for (const mediaId of mediaIds) {
          if (assignedSet.has(mediaId)) { dupes++; continue; }
          assignedSet.add(mediaId);
          toAdd.push(mediaId);
          newIds.push(mediaId);
        }
        if (toAdd.length) {
          // Appending lengthens the loop — keep what viewers see right now
          const epoch = await _epochKeepingClock(channelId, newIds);
          const batch = _fs().writeBatch(_fs().db);
          for (const mediaId of toAdd) {
            maxOrder++;
            batch.set(_fs().doc(_fsCollection(COL_CH_ITEMS)), {
              channelId,
              mediaId,
              order:    maxOrder,
              addedAt:  Date.now(),
            });
          }
          if (epoch) batch.update(_fsDoc(COL_CHANNELS, channelId), { epochMs: epoch });
          await batch.commit();
          added += toAdd.length;
        }
      } catch (e) {
        console.warn(LOG, 'assign error', e);
        if (status) { status.textContent = 'Error: ' + e.message; status.style.color = '#ff6655'; }
        return;
      }
    }

    let msg = '✓ Added ' + added + ' assignment' + (added !== 1 ? 's' : '');
    if (dupes > 0) msg += ' (' + dupes + ' duplicate' + (dupes !== 1 ? 's' : '') + ' skipped)';
    if (status) { status.textContent = msg; status.style.color = '#44dd88'; }
    setTimeout(_closeAssignDialog, 2000);
  }

  /* ── Library: Upload Music/Audio ── */

  function _libUploadAudio() {
    _libUploadFile('audio');
  }

  function _libUploadVideo() {
    _libUploadFile('video');
  }

  function _libUploadFile(defaultKind) {
    const overlay = _el('snxTvUploadOverlay');
    if (!overlay) return;
    overlay.style.display = 'flex';

    // Authoritative kind for this action — set select and restrict accept
    const kindSel = _el('snxTvLibUploadKind');
    if (kindSel && defaultKind) kindSel.value = defaultKind;

    const fi = _el('snxTvLibUploadFile');
    if (fi) {
      fi.value = '';
      // Restrict the file picker to the correct media type so the user cannot
      // accidentally choose the wrong kind (e.g. an audio file from the Video
      // upload button).  Fall back to all three types if defaultKind is unknown.
      fi.accept = defaultKind === 'video' ? 'video/*'
                : defaultKind === 'audio' ? 'audio/*'
                : defaultKind === 'image' ? 'image/*'
                : 'video/*,audio/*,image/*';
    }

    // Reset remaining form fields
    const ti = _el('snxTvLibUploadTitle');
    if (ti) ti.value = '';
    const ai = _el('snxTvLibUploadArtist');
    if (ai) ai.value = '';
    const prog = _el('snxTvLibUploadProgressWrap');
    if (prog) prog.classList.remove('visible');
    const bar = _el('snxTvLibUploadProgressBar');
    if (bar) bar.style.width = '0%';
    _showStatus('snxTvLibUploadStatus', '', '');
  }

  function _closeUploadOverlay() {
    const overlay = _el('snxTvUploadOverlay');
    if (overlay) overlay.style.display = 'none';
  }

  /* Map a MIME type string to the canonical mediaKind value.
     Returns 'video', 'audio', 'image', or null for unknown/unsupported types. */
  function _kindFromMime(mime) {
    if (!mime) return null;
    if (mime.startsWith('video/'))                                     return 'video';
    if (mime.startsWith('audio/'))                                     return 'audio';
    if (mime.startsWith('image/'))                                     return 'image';
    // application/octet-stream can legitimately be audio (some browsers report
    // this for MP3/AAC downloads) — treat it as unknown so the caller can fall
    // back to the select value rather than silently misclassifying.
    return null;
  }

  function _libDoUpload() {
    const fileInput   = _el('snxTvLibUploadFile');
    const titleInput  = _el('snxTvLibUploadTitle');
    const artistInput = _el('snxTvLibUploadArtist');
    const kindSel     = _el('snxTvLibUploadKind');

    const file   = fileInput  && fileInput.files[0];
    const title  = titleInput  ? titleInput.value.trim()  : '';
    const artist = artistInput ? artistInput.value.trim() : '';

    if (!file) { _showStatus('snxTvLibUploadStatus', 'Select a file first.', 'err'); return; }

    // Derive mediaKind from the file's MIME type (authoritative).
    // Fall back to the <select> value only when the browser reports an ambiguous
    // MIME (e.g. application/octet-stream).  This prevents stale select state
    // from causing a mediaKind/file-type mismatch on the server.
    const mimeKind    = _kindFromMime(file.type);
    const selectKind  = kindSel ? kindSel.value : 'audio';
    const mediaKind   = mimeKind || selectKind;

    if (!['video', 'audio', 'image'].includes(mediaKind)) {
      _showStatus('snxTvLibUploadStatus',
        'Unsupported file type "' + (file.type || 'unknown') + '". Please choose a video, audio, or image file.',
        'err');
      return;
    }

    // Keep the <select> in sync so the user sees what kind will be uploaded.
    if (kindSel) kindSel.value = mediaKind;

    _showStatus('snxTvLibUploadStatus', 'Uploading…', 'info');
    const prog = _el('snxTvLibUploadProgressWrap');
    const bar  = _el('snxTvLibUploadProgressBar');
    if (prog) prog.classList.add('visible');
    if (bar)  bar.style.width = '0%';

    // Measure the length from the local file so the item can join the
    // shared broadcast clock immediately (no backfill needed).
    const durationP = _probeDuration(file, mediaKind);

    _getIdToken().then(token => {
      const fd = new FormData();
      fd.append('file', file);
      fd.append('mediaKind', mediaKind);
      fd.append('title',  title);
      fd.append('artist', artist);

      const xhr = new XMLHttpRequest();
      xhr.open('POST', WORKER + '/tv/upload-media-library');
      xhr.setRequestHeader('Authorization', 'Bearer ' + token);

      xhr.upload.onprogress = e => {
        if (e.lengthComputable && bar) bar.style.width = Math.round(e.loaded / e.total * 90) + '%';
      };

      xhr.onload = () => {
        if (bar) bar.style.width = '100%';
        let res;
        try { res = JSON.parse(xhr.responseText); } catch (_) { res = {}; }
        if (xhr.status === 200 && res.url) {
          _onLibraryUploadSuccess(res, title, artist, mediaKind, durationP);
        } else {
          _showStatus('snxTvLibUploadStatus', 'Upload failed: ' + (res.error || xhr.status), 'err');
          if (prog) setTimeout(() => prog.classList.remove('visible'), 2000);
        }
      };
      xhr.onerror = () => {
        _showStatus('snxTvLibUploadStatus', 'Network error during upload.', 'err');
        if (prog) prog.classList.remove('visible');
      };
      xhr.send(fd);
    }).catch(e => _showStatus('snxTvLibUploadStatus', 'Auth error: ' + e.message, 'err'));
  }

  function _onLibraryUploadSuccess(res, title, artist, mediaKind, durationP) {
    const prog = _el('snxTvLibUploadProgressWrap');

    const mediaData = {
      url:       res.url,
      key:       res.key,
      mediaKind,
      title:     title  || res.key.split('/').pop() || 'Untitled',
      artist:    artist || '',
      artworkUrl:'',
      fileName:  res.key.split('/').pop() || '',
      createdAt: Date.now(),
    };

    Promise.resolve(durationP).catch(() => null)
      .then(dur => {
        if (dur > 0) mediaData.duration = dur;
        return _fsAddDoc(_fsCollection(COL_LIBRARY), mediaData);
      })
      .then(() => {
        _showStatus('snxTvLibUploadStatus', '✓ Upload complete! Media saved to library.', 'ok');
        if (prog) setTimeout(() => prog.classList.remove('visible'), 1500);
        setTimeout(_closeUploadOverlay, 2200);
      })
      .catch(e => {
        _showStatus('snxTvLibUploadStatus', 'Firestore error: ' + e.message, 'err');
        if (prog) prog.classList.remove('visible');
      });
  }

  /* ════════════════════════════════════════════════════════════
     NETWORK SETUP  (Founder only)
  ════════════════════════════════════════════════════════════ */

  /**
   * Create the five network channels and give every channel a broadcast
   * epoch.  Idempotent: existing channels keep their name/description/order;
   * only missing fields are added.  Never deletes anything.
   */
  async function _studioSetupNetwork() {
    if (!_isFounder()) return;
    _showStatus('snxTvNetworkStatus', 'Setting up the network…', 'info');
    await _syncClock();
    const epoch = Math.floor(_serverNow());
    let created = 0, clocked = 0;
    try {
      for (const def of NETWORK_CHANNELS) {
        const existing = _channels.find(c => c.id === def.id);
        const data = {};
        if (!existing) {
          Object.assign(data, {
            id: def.id, name: def.name, description: def.description, icon: def.icon,
            artworkUrl: '', order: def.order, network: true, createdAt: Date.now(),
          });
          created++;
        }
        if (!_channelEpoch(existing)) { data.epochMs = epoch; if (existing) clocked++; }
        if (Object.keys(data).length) await _fsSetDoc(_fsDoc(COL_CHANNELS, def.id), data, { merge: true });
      }
      // Older custom channels join the shared clock too (content untouched)
      for (const ch of _channels) {
        if (NETWORK_CHANNELS.some(d => d.id === ch.id)) continue;
        if (_channelEpoch(ch)) continue;
        await _fsSetDoc(_fsDoc(COL_CHANNELS, ch.id), { epochMs: epoch }, { merge: true });
        clocked++;
      }
      _showStatus('snxTvNetworkStatus',
        '✓ Network ready — ' + created + ' channel(s) created, ' + clocked + ' existing channel(s) put on the shared clock.', 'ok');
    } catch (e) {
      _showStatus('snxTvNetworkStatus', 'Error: ' + (e && e.message), 'err');
    }
  }

  /** Measure and save the length of every library item that has none. */
  async function _studioScanDurations() {
    if (!_isFounder()) return;
    const todo = _libraryAll.filter(m =>
      (m.mediaKind === 'video' || m.mediaKind === 'audio') && !(Number(m.duration) > 0) && m.url);
    if (todo.length === 0) {
      _showStatus('snxTvNetworkStatus', '✓ Every video and song already has its length.', 'ok');
      return;
    }
    let ok = 0, failed = 0;
    for (let i = 0; i < todo.length; i++) {
      const m = todo[i];
      _showStatus('snxTvNetworkStatus', 'Measuring ' + (i + 1) + ' of ' + todo.length + ': ' + (m.title || m.id) + '…', 'info');
      const d = await _probeDuration(m.url, m.mediaKind);
      if (d > 0) {
        try { await _fsUpdateDoc(_fsDoc(COL_LIBRARY, m.id), { duration: d }); ok++; }
        catch (_) { failed++; }
      } else {
        failed++;
      }
    }
    _showStatus('snxTvNetworkStatus',
      '✓ Saved ' + ok + ' length(s)' + (failed ? ' — ' + failed + ' could not be read (check the file plays).' : '.'),
      failed ? 'err' : 'ok');
  }

  /* TV visibility for members — siteSettings/pageVisibility.tv (default OFF).
     The Founder always sees TV; members only when this is switched on. */
  function _isTvPublic() {
    const v = global._snxPageVisibilityData;
    return !!(v && v.tv === true);
  }

  function _renderPublicBtn() {
    const b = _el('snxTvPublicBtn');
    if (!b) return;
    const on = _isTvPublic();
    b.textContent = on ? '👁 TV is visible to members — hide it' : '🔒 TV is Founder-only — show it to members';
    b.className = 'snx-tv-btn ' + (on ? 'snx-tv-btn-danger' : 'snx-tv-btn-success');
  }

  async function _studioTogglePublic() {
    if (!_isFounder()) return;
    const next = !_isTvPublic();
    const ok = global.confirm
      ? global.confirm(next
          ? 'Show Shadow Nexus TV to all members now?'
          : 'Hide Shadow Nexus TV from members? (You will still see it.)')
      : true;
    if (!ok) return;
    try {
      await _fsSetDoc(_fsDoc('siteSettings', 'pageVisibility'), { tv: next }, { merge: true });
      global._snxPageVisibilityData = Object.assign({}, global._snxPageVisibilityData || {}, { tv: next });
      if (typeof global._applyPageVisibility === 'function') global._applyPageVisibility(global._snxPageVisibilityData);
      _renderPublicBtn();
      _showStatus('snxTvNetworkStatus', next ? '✓ TV is now visible to members.' : '✓ TV is hidden from members.', 'ok');
    } catch (e) {
      _showStatus('snxTvNetworkStatus', 'Error: ' + (e && e.message), 'err');
    }
  }

  /* ════════════════════════════════════════════════════════════
     CHANNELS TAB (create / delete channels)
  ════════════════════════════════════════════════════════════ */

  function _renderStudioChannelList() {
    const list = _el('snxTvStudioChList');
    if (!list) return;

    if (_channels.length === 0) {
      list.innerHTML = '<li style="color:#4a7a9a;font-size:13px;padding:8px 0;">No channels yet.</li>';
      return;
    }

    _renderPublicBtn();
    list.innerHTML = _channels.map(ch => (
      '<li class="snx-tv-ch-row">' +
        '<span class="snx-tv-ch-row-name">' + _esc((ch.icon ? ch.icon + ' ' : '') + ch.name) +
          '<span style="display:block;font-size:10px;font-weight:600;color:' +
            (_channelEpoch(ch) ? '#3ddc84' : '#c9a227') + ';">' +
            (_channelEpoch(ch) ? '● Shared clock on' : '○ No broadcast clock — run Set up') +
          '</span></span>' +
        '<button class="snx-tv-btn snx-tv-btn-primary" ' +
          'onclick="window.SNXTv.studioOpenChannelContent(' + _json(ch.id) + ')">Manage Content</button>' +
        '<button class="snx-tv-btn snx-tv-btn-danger" ' +
          'onclick="window.SNXTv.studioDeleteChannel(' + _json(ch.id) + ')">Delete</button>' +
      '</li>'
    )).join('');
  }

  function _studioCreateChannel() {
    const nameEl = _el('snxTvNewChName');
    const descEl = _el('snxTvNewChDesc');
    const name   = nameEl ? nameEl.value.trim() : '';
    const desc   = descEl ? descEl.value.trim() : '';
    if (!name) { _showStatus('snxTvCreateChStatus', 'Channel name is required.', 'err'); return; }

    const id = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64)
               + '-' + Date.now().toString(36);

    _fsSetDoc(_fsDoc(COL_CHANNELS, id), {
      id, name, description: desc, artworkUrl: '', order: _channels.length, createdAt: Date.now(),
    })
      .then(() => {
        _showStatus('snxTvCreateChStatus', 'Channel "' + name + '" created!', 'ok');
        if (nameEl) nameEl.value = '';
        if (descEl) descEl.value = '';
      })
      .catch(e => _showStatus('snxTvCreateChStatus', 'Error: ' + e.message, 'err'));
  }

  function _studioDeleteChannel(channelId) {
    const ch = _channels.find(c => c.id === channelId);
    if (!ch) return;
    // Show a custom in-page confirmation overlay instead of window.confirm(),
    // which some browsers silently suppress (returns false) in certain contexts.
    _openDeleteConfirmDialog(ch);
  }

  /* Custom delete-confirmation overlay — avoids window.confirm() suppression */
  function _openDeleteConfirmDialog(ch) {
    const overlay = _el('snxTvDeleteConfirmOverlay');
    if (!overlay) return;

    const nameEl = _el('snxTvDeleteConfirmChName');
    if (nameEl) nameEl.textContent = ch.name;

    overlay.style.display = 'flex';

    // Wire buttons — replace handlers each time so stale channelId never fires
    const confirmBtn = _el('snxTvDeleteConfirmBtn');
    const cancelBtn  = _el('snxTvDeleteCancelBtn');
    if (confirmBtn) confirmBtn.onclick = () => { _closeDeleteConfirmDialog(); _doDeleteChannel(ch); };
    if (cancelBtn)  cancelBtn.onclick  = _closeDeleteConfirmDialog;
  }

  function _closeDeleteConfirmDialog() {
    const overlay = _el('snxTvDeleteConfirmOverlay');
    if (overlay) overlay.style.display = 'none';
  }

  function _doDeleteChannel(ch) {
    const channelId = ch.id;
    _showStatus('snxTvDeleteChStatus', 'Deleting "' + ch.name + '"…', 'info');

    _fsDeleteDoc(_fsDoc(COL_CHANNELS, channelId))
      .then(() => {
        _showStatus('snxTvDeleteChStatus', '✓ Channel "' + ch.name + '" deleted.', 'ok');

        // If this was the active playback channel, stop and switch to another
        if (_activeChannel && _activeChannel.id === channelId) {
          _stopPlayback();
          _activeChannel = null;
          if (_chItemsUnsub)    { _chItemsUnsub();    _chItemsUnsub    = null; }
          if (_studioMediaUnsub){ _studioMediaUnsub(); _studioMediaUnsub = null; }
          // Pick any remaining channel (snapshot will have already removed this one)
          const remaining = _channels.filter(c => c.id !== channelId);
          if (remaining.length > 0) {
            _selectChannel(remaining[0].id, true);
          } else {
            _showWaiting();
          }
        }

        // Clean up studio channel state
        if (_studioChannel && _studioChannel.id === channelId) {
          _studioChannel = null;
          if (_chContentUnsub) { _chContentUnsub(); _chContentUnsub = null; }
          _chContentItems = [];
          _renderChContent();
          _renderChContentChannelPicker();
        }

        // Best-effort: remove tv_channel_items for this channel
        const col = _fsCollection(COL_CH_ITEMS);
        const q   = _fsQuery(col, _fsWhere('channelId', '==', channelId));
        _fsGetDocs(q).then(snap => {
          snap.forEach(d => _fsDeleteDoc(d.ref).catch(() => {}));
        }).catch(() => {});
      })
      .catch(e => {
        console.warn(LOG, 'delete channel error', e);
        const msg = (e && e.code === 'permission-denied')
          ? '✗ Permission denied. Ensure Firestore rules are deployed and you are signed in as founder.'
          : '✗ Delete failed: ' + (e && e.message ? e.message : String(e));
        _showStatus('snxTvDeleteChStatus', msg, 'err');
      });
  }

  /* ════════════════════════════════════════════════════════════
     CHANNEL CONTENT TAB (ordered list of assignments)
  ════════════════════════════════════════════════════════════ */

  function _renderChContentChannelPicker() {
    const container = _el('snxTvChContentPicker');
    const label     = _el('snxTvChContentLabel');

    if (label) {
      if (_studioChannel) {
        label.innerHTML = '<span style="color:#00AEEF;">✔ Channel:</span> <strong style="color:#e0f0ff;">' + _esc(_studioChannel.name) + '</strong>';
      } else {
        label.textContent = _channels.length ? 'Select a channel below.' : 'No channels yet — create one on the Channels tab.';
      }
    }

    if (!container) return;
    if (_channels.length === 0) {
      container.innerHTML = '<p style="color:#4a7a9a;font-size:13px;margin:0 0 12px;">No channels yet.</p>';
      return;
    }

    container.innerHTML = _channels.map(ch => {
      const sel = _studioChannel && _studioChannel.id === ch.id;
      return (
        '<div class="snx-tv-channel-card' + (sel ? ' active-channel' : '') + '" ' +
        'data-ch-id="' + _esc(ch.id) + '" role="button" tabindex="0" ' +
        'style="margin-bottom:8px;' + (sel ? 'border-color:rgba(0,174,239,0.90);box-shadow:0 0 18px rgba(0,174,239,0.30);' : '') + '" ' +
        'onclick="window.SNXTv.studioSelectChannelContent(' + _json(ch.id) + ')" ' +
        'onkeydown="if(event.key===\'Enter\'||event.key===\' \')window.SNXTv.studioSelectChannelContent(' + _json(ch.id) + ')">' +
          '<div class="snx-tv-ch-art">' + (ch.artworkUrl ? '' : '📺') + '</div>' +
          '<div class="snx-tv-ch-info">' +
            '<div class="snx-tv-ch-name">' + _esc(ch.name) + '</div>' +
            '<div class="snx-tv-ch-meta">' + _esc(ch.description || '') + '</div>' +
          '</div>' +
          (sel ? '<span class="snx-tv-ch-badge playing">✔ Selected</span>' : '<span class="snx-tv-ch-badge">Select</span>') +
        '</div>'
      );
    }).join('');
  }

  function _studioSelectChannelContent(channelId) {
    const ch = _channels.find(c => c.id === channelId);
    if (!ch) return;
    _studioChannel = ch;
    _renderChContentChannelPicker();
    _loadChContent(channelId);
  }

  function studioOpenChannelContent(channelId) {
    const ch = _channels.find(c => c.id === channelId);
    if (!ch) return;
    _studioChannel = ch;
    _switchStudioTab('channel-content');
    _renderChContentChannelPicker();
    _loadChContent(channelId);
  }

  function _loadChContent(channelId) {
    if (_chContentUnsub) { _chContentUnsub(); _chContentUnsub = null; }
    _chContentItems = [];
    _renderChContent();

    const col = _fsCollection(COL_CH_ITEMS);
    const q   = _fsQuery(col,
      _fsWhere('channelId', '==', channelId),
      _fsOrderBy('order', 'asc')
    );

    _chContentUnsub = _fsOnSnapshot(q, async snap => {
      const items = [];
      snap.forEach(d => items.push({ _assignId: d.id, ...d.data() }));
      items.sort((a, b) => (a.order || 0) - (b.order || 0));

      // Resolve media titles from library cache or fetch
      for (const item of items) {
        if (!_libraryCache[item.mediaId]) {
          try {
            const { getDoc } = _fs();
            const docSnap = await getDoc(_fsDoc(COL_LIBRARY, item.mediaId));
            if (docSnap.exists()) _libraryCache[item.mediaId] = { id: docSnap.id, ...docSnap.data() };
          } catch (_) {}
        }
      }

      _chContentItems = items;
      _renderChContent();
    }, err => {
      console.warn(LOG, 'ch content error', err);
    });
  }

  function _renderChContent() {
    const list = _el('snxTvChContentList');
    if (!list) return;

    const titleEl = _el('snxTvChContentTitle');
    if (titleEl) titleEl.textContent = _studioChannel ? 'Content for: ' + _studioChannel.name : 'Select a channel above';

    // Show/hide the "Add from Library" button based on whether a channel is selected
    const addBtn = _el('snxTvChContentAddBtn');
    if (addBtn) addBtn.style.display = _studioChannel ? '' : 'none';

    // Clear status on re-render
    _showStatus('snxTvChContentStatus', '', '');

    if (!_studioChannel) {
      list.innerHTML = '';
      return;
    }

    if (_chContentItems.length === 0) {
      list.innerHTML = '<li style="color:#4a7a9a;font-size:13px;padding:8px 0;">No media assigned yet. Use the "+ Add from Library" button above or go to Media Library → Add to Channel.</li>';
      return;
    }

    list.innerHTML = _chContentItems.map((item, idx) => {
      const media = _libraryCache[item.mediaId] || {};
      const title = media.title || media.fileName || item.mediaId || 'Unknown';
      const kind  = media.mediaKind || '';
      return (
        '<li class="snx-tv-media-row">' +
          '<span class="snx-tv-drag-handle" title="Drag to reorder">⠿</span>' +
          '<span class="snx-tv-media-row-icon">' + (KIND_ICON[kind] || '📁') + '</span>' +
          '<div class="snx-tv-media-row-info">' +
            '<div class="snx-tv-media-row-title">' + _esc(title) + '</div>' +
            '<div class="snx-tv-media-row-meta">' + (media.artist ? _esc(media.artist) + ' · ' : '') + _esc(kind) + '</div>' +
          '</div>' +
          '<div style="display:flex;gap:4px;">' +
            (idx > 0
              ? '<button class="snx-tv-btn snx-tv-btn-xs" onclick="window.SNXTv.chContentMoveUp(' + _json(item._assignId) + ')">↑</button>'
              : '<span style="width:28px;"></span>') +
            (idx < _chContentItems.length - 1
              ? '<button class="snx-tv-btn snx-tv-btn-xs" onclick="window.SNXTv.chContentMoveDown(' + _json(item._assignId) + ')">↓</button>'
              : '<span style="width:28px;"></span>') +
            '<button class="snx-tv-btn snx-tv-btn-xs snx-tv-btn-danger" ' +
              'onclick="window.SNXTv.chContentRemove(' + _json(item._assignId) + ')">Remove</button>' +
          '</div>' +
        '</li>'
      );
    }).join('');
  }

  /* Move up / down (swap order values) */
  function _chContentMoveUp(assignId) {
    const idx = _chContentItems.findIndex(x => x._assignId === assignId);
    if (idx <= 0) return;
    _swapChItemOrder(idx, idx - 1);
  }

  function _chContentMoveDown(assignId) {
    const idx = _chContentItems.findIndex(x => x._assignId === assignId);
    if (idx < 0 || idx >= _chContentItems.length - 1) return;
    _swapChItemOrder(idx, idx + 1);
  }

  function _swapChItemOrder(idxA, idxB) {
    const a = _chContentItems[idxA];
    const b = _chContentItems[idxB];
    const orderA = a.order;
    const orderB = b.order;
    const channelId = _studioChannel && _studioChannel.id;
    const ids = _chContentItems.map(x => x.mediaId);
    ids[idxA] = b.mediaId; ids[idxB] = a.mediaId;
    (async () => {
      const epoch = channelId ? await _epochKeepingClock(channelId, ids) : null;
      const batch = _fs().writeBatch(_fs().db);
      batch.update(_fsDoc(COL_CH_ITEMS, a._assignId), { order: orderB });
      batch.update(_fsDoc(COL_CH_ITEMS, b._assignId), { order: orderA });
      if (epoch) batch.update(_fsDoc(COL_CHANNELS, channelId), { epochMs: epoch });
      await batch.commit();
    })().catch(e => console.warn(LOG, 'reorder error', e));
  }

  /* Remove from channel (does NOT delete from library) */
  function _chContentRemove(assignId) {
    const item  = _chContentItems.find(x => x._assignId === assignId);
    const media = item && _libraryCache[item.mediaId];
    const name  = media ? (media.title || media.fileName || 'this item') : 'this item';
    // Direct remove — no native confirm() needed since the Remove button is a
    // deliberate action inside the content editor and the operation is reversible
    // (the founder can re-add the item from the library).
    const channelId = _studioChannel && _studioChannel.id;
    const ids = _chContentItems.filter(x => x._assignId !== assignId).map(x => x.mediaId);
    (async () => {
      const epoch = channelId ? await _epochKeepingClock(channelId, ids) : null;
      const batch = _fs().writeBatch(_fs().db);
      batch.delete(_fsDoc(COL_CH_ITEMS, assignId));
      if (epoch) batch.update(_fsDoc(COL_CHANNELS, channelId), { epochMs: epoch });
      await batch.commit();
    })()
      .then(() => {
        _showStatus('snxTvChContentStatus', '✓ "' + name + '" removed from channel.', 'ok');
      })
      .catch(e => {
        console.warn(LOG, 'remove ch item error', e);
        _showStatus('snxTvChContentStatus', '✗ Remove failed: ' + (e && e.message ? e.message : String(e)), 'err');
      });
  }

  /* Add library items to the currently-selected channel from within the
     Channel Content pane.  Reuses the existing assign-to-channel dialog but
     pre-selects the current channel so the founder only has to confirm. */
  function _chContentAddFromLibrary() {
    if (!_studioChannel) {
      _showStatus('snxTvChContentStatus', 'Select a channel first.', 'err');
      return;
    }
    if (_libraryAll.length === 0) {
      _showStatus('snxTvChContentStatus', 'No items in the Media Library yet. Upload some first.', 'err');
      return;
    }
    // Show a library picker in the existing assign overlay.  We open it and
    // pre-tick the currently-selected channel so the founder just picks items.
    _openLibraryPickerForChannel(_studioChannel.id);
  }

  /* Opens a media-picker overlay so the founder can select items from the
     library and add them directly to the given channel. */
  function _openLibraryPickerForChannel(channelId) {
    const overlay = _el('snxTvLibPickerOverlay');
    if (!overlay) return;

    const ch = _channels.find(c => c.id === channelId);
    if (!ch) return;

    const chNameEl = _el('snxTvLibPickerChName');
    if (chNameEl) chNameEl.textContent = ch.name;

    // Populate list — exclude items already assigned to this channel
    const alreadyAssigned = new Set(_chContentItems.map(i => i.mediaId));
    const list = _el('snxTvLibPickerList');
    if (list) {
      if (_libraryAll.length === 0) {
        list.innerHTML = '<p style="color:#4a7a9a;font-size:13px;">No items in library.</p>';
      } else {
        list.innerHTML = _libraryAll.map(m => {
          const disabled = alreadyAssigned.has(m.id);
          return (
            '<label class="snx-tv-assign-ch-label" style="' + (disabled ? 'opacity:.45;' : '') + '">' +
              '<input type="checkbox" value="' + _esc(m.id) + '"' + (disabled ? ' disabled' : '') + '> ' +
              '<span>' + (KIND_ICON[m.mediaKind] || '📁') + ' ' + _esc(m.title || m.fileName || m.id) + '</span>' +
            '</label>'
          );
        }).join('');
      }
    }

    overlay.style.display = 'flex';

    const confirmBtn = _el('snxTvLibPickerConfirmBtn');
    const cancelBtn  = _el('snxTvLibPickerCancelBtn');
    const statusEl   = _el('snxTvLibPickerStatus');

    if (statusEl) { statusEl.textContent = ''; statusEl.style.color = ''; }

    if (cancelBtn) cancelBtn.onclick = () => {
      overlay.style.display = 'none';
    };

    if (confirmBtn) confirmBtn.onclick = async () => {
      const checked = list
        ? Array.from(list.querySelectorAll('input[type=checkbox]:checked')).map(el => el.value)
        : [];
      if (checked.length === 0) {
        if (statusEl) { statusEl.textContent = 'Select at least one item.'; statusEl.style.color = '#ff6655'; }
        return;
      }
      confirmBtn.disabled = true;
      if (statusEl) { statusEl.textContent = 'Adding…'; statusEl.style.color = '#00AEEF'; }

      // Determine highest current order
      let maxOrder = _chContentItems.reduce((m, i) => Math.max(m, i.order || 0), -1);
      let added = 0;
      const alreadySet = new Set(_chContentItems.map(i => i.mediaId));

      const toAdd = checked.filter(id => !alreadySet.has(id));
      try {
        if (toAdd.length) {
          const newIds = _chContentItems.map(i => i.mediaId).concat(toAdd);
          const epoch = await _epochKeepingClock(channelId, newIds);
          const batch = _fs().writeBatch(_fs().db);
          for (const mediaId of toAdd) {
            maxOrder++;
            batch.set(_fs().doc(_fsCollection(COL_CH_ITEMS)), {
              channelId,
              mediaId,
              order:   maxOrder,
              addedAt: Date.now(),
            });
          }
          if (epoch) batch.update(_fsDoc(COL_CHANNELS, channelId), { epochMs: epoch });
          await batch.commit();
          added = toAdd.length;
        }
      } catch (e) {
        console.warn(LOG, 'lib picker add error', e);
        if (statusEl) { statusEl.textContent = '✗ Error: ' + (e && e.message ? e.message : String(e)); statusEl.style.color = '#ff6655'; }
        confirmBtn.disabled = false;
        return;
      }

      if (statusEl) { statusEl.textContent = '✓ Added ' + added + ' item' + (added !== 1 ? 's' : '') + ' to channel.'; statusEl.style.color = '#44dd88'; }
      confirmBtn.disabled = false;
      setTimeout(() => { overlay.style.display = 'none'; }, 1500);
    };
  }

  /* ════════════════════════════════════════════════════════════
     OPEN CHANNEL CONTENT FROM CHANNELS TAB
  ════════════════════════════════════════════════════════════ */
  // Public shim to allow inline onclick from _renderStudioChannelList
  function _studioOpenChannelContent(channelId) {
    studioOpenChannelContent(channelId);
  }

  /* ════════════════════════════════════════════════════════════
     PAGE DOM (idempotent builder)
  ════════════════════════════════════════════════════════════ */

  function _ensurePageDom() {
    const page = _el('tvPage');
    if (!page || _el('snxTvPlayerWrap')) return;

    page.innerHTML = [

      /* ══════════════════════════════════════════
         HOME VIEW
      ══════════════════════════════════════════ */
      '<div class="snx-tv-view" id="snxTvHomeView">',

        /* ── Hero / Featured ── */
        '<div class="snx-tv-hero" id="snxTvHero">',
          '<div class="snx-tv-hero-bg" id="snxTvHeroBg"></div>',
          '<div class="snx-tv-hero-overlay"></div>',
          '<div class="snx-tv-hero-content">',
            '<div class="snx-tv-hero-eyebrow">',
              '<span class="snx-tv-service-badge">📺 SHADOW NEXUS TV</span>',
              '<span class="snx-tv-hero-live" id="snxTvHeroLive" style="display:none;"><span class="snx-tv-onair-dot"></span> LIVE NOW</span>',
            '</div>',
            '<h1 class="snx-tv-hero-title" id="snxTvHeroTitle">Shadow Nexus TV</h1>',
            '<p class="snx-tv-hero-sub" id="snxTvHeroSub">Loading channels…</p>',
            '<div class="snx-tv-hero-actions">',
              '<button class="snx-tv-watch-btn" onclick="window.SNXTv.showPlayerView()">▶ Watch Now</button>',
              '<button class="snx-tv-guide-btn" onclick="window.SNXTv.toggleGuide()">📋 What\'s On</button>',
              '<button class="snx-tv-guide-btn" id="snxTvSubmitBtn" onclick="window.SNXTvSubmit && window.SNXTvSubmit.open()">📤 Submit</button>',
            '</div>',
          '</div>',
        '</div>',

        /* ── Live Channels Section ── */
        '<div class="snx-tv-section">',
          '<div class="snx-tv-section-header">',
            '<h2 class="snx-tv-section-title">Live Channels</h2>',
          '</div>',
          '<div class="snx-tv-home-ch-grid" id="snxTvHomeChGrid">',
            '<div class="snx-tv-home-loading">Loading channels…</div>',
          '</div>',
        '</div>',

        /* ── Founder Studio Bar (home) ── */
        '<div class="snx-tv-studio-bar" id="snxTvStudioBar" style="display:none;">',
          '<span class="snx-tv-studio-label">👑 Founder Tools</span>',
          '<button class="snx-tv-studio-toggle-btn" id="snxTvStudioToggleBtn" onclick="window.SNXTv.toggleStudio()">📺 TV Studio</button>',
        '</div>',

      '</div>',
      /* end home view */

      /* ══════════════════════════════════════════
         PLAYER VIEW
      ══════════════════════════════════════════ */
      '<div class="snx-tv-view" id="snxTvPlayerView" style="display:none;">',

        /* ── Back nav + channel badge ── */
        '<div class="snx-tv-player-topbar">',
          '<button class="snx-tv-back-btn" onclick="window.SNXTv.showHomeView()">← Back</button>',
          '<span class="snx-tv-player-ch-label" id="snxTvPlayerChLabel">TV</span>',
          '<button class="snx-tv-guide-btn-sm" onclick="window.SNXTv.toggleGuide()">📋 Guide</button>',
        '</div>',

        /* ── Player ── */
        '<div class="snx-tv-player-wrap" id="snxTvPlayerWrap">',
          '<div id="snxTvPlayerInner" style="width:100%;height:100%;position:relative;">',
            '<video id="snxTvVideo" data-snx-media-exempt="1" playsinline webkit-playsinline preload="metadata" style="display:none;"></video>',
            '<audio id="snxTvAudio" preload="none" crossorigin="anonymous"></audio>',
            '<canvas id="snxTvVisualizer"></canvas>',
            '<div class="snx-tv-viz-overlay" id="snxTvVizOverlay">',
              '<div class="snx-tv-viz-title"></div>',
              '<div class="snx-tv-viz-artist"></div>',
            '</div>',
            /* Loading overlay */
            '<div class="snx-tv-player-loading" id="snxTvPlayerLoading" style="display:none;">',
              '<div class="snx-tv-spinner"></div>',
            '</div>',
            /* HUD — real playback timeline, always visible at bottom of player */
            '<div class="snx-tv-hud" id="snxTvHud">',
              '<span class="snx-tv-hud-elapsed" id="snxTvHudElapsed">00:00</span>',
              '<div class="snx-tv-hud-track">',
                '<div class="snx-tv-hud-bar-wrap">',
                  '<div class="snx-tv-hud-bar" id="snxTvHudBar"></div>',
                '</div>',
                '<div class="snx-tv-hud-times">',
                  '<span id="snxTvHudDuration">--:--</span>',
                  '<span id="snxTvHudRemaining" class="snx-tv-hud-remaining"></span>',
                '</div>',
              '</div>',
              '<button class="snx-tv-fullscreen-btn" id="snxTvFullscreenBtn" title="Fullscreen" onclick="window.SNXTv.toggleFullscreen()">⛶</button>',
              '<span class="snx-tv-hud-state" id="snxTvHudState"></span>',
            '</div>',
            /* Autoplay-blocked prompt — small, only shown when browser requires interaction */
            '<div class="snx-tv-play-overlay" id="snxTvPlayOverlay">',
              '<button class="snx-tv-play-btn" id="snxTvPlayBtn">▶ Enable Sound</button>',
            '</div>',
          '</div>',
          '<span class="snx-tv-channel-badge" id="snxTvChannelBadge">TV</span>',
        '</div>',

        /* ── Now Playing ── */
        '<div class="snx-tv-now-playing">',
          '<div class="snx-tv-np-art" id="snxTvNpArt">📺</div>',
          '<div class="snx-tv-np-info">',
            '<div class="snx-tv-np-title" id="snxTvNpTitle">Loading…</div>',
            '<div class="snx-tv-np-sub"   id="snxTvNpSub"></div>',
            '<div id="snxTvPremiereBanner" style="display:none;margin-top:4px;font-size:12px;color:#e6f5ff;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;"></div>',
            '<div id="snxTvLiveBanner" style="display:none;"></div>',
            '<button type="button" class="snx-tv-np-credit" id="snxTvNpCredit" style="display:none;align-items:center;gap:6px;margin-top:4px;padding:3px 10px 3px 3px;border-radius:999px;border:1px solid rgba(0,174,239,.35);background:rgba(0,174,239,.08);color:#8fd8ff;font-size:12px;font-weight:700;cursor:pointer;max-width:100%;"></button>',
          '</div>',
          '<div class="snx-tv-np-channel" id="snxTvNpChannel"></div>',
          '<button type="button" id="snxTvNpReport" title="Report this" aria-label="Report what is playing" style="display:none;flex:0 0 auto;margin-left:6px;min-height:32px;padding:4px 10px;border-radius:999px;border:1px solid rgba(255,170,0,.4);background:rgba(255,170,0,.08);color:#ffaa44;font-size:12px;font-weight:700;cursor:pointer;">🚩 Report</button>',
        '</div>',

        /* ── TV Guide (collapsible, in player view) ── */
        '<div class="snx-tv-guide-drawer" id="snxTvGuideDrawer" style="display:none;">',
          '<div class="snx-tv-guide-drawer-header">',
            '<span class="snx-tv-guide-drawer-title">📋 What\'s On</span>',
            '<button class="snx-tv-guide-close" onclick="window.SNXTv.toggleGuide()">✕</button>',
          '</div>',
          '<div class="snx-tv-guide-panel" id="snxTvGuidePanel">',
            '<div class="snx-tv-guide-empty">Loading…</div>',
          '</div>',
        '</div>',

        /* ── Channel Guide (compact horizontal in player) ── */
        '<div class="snx-tv-guide">',
          '<p class="snx-tv-guide-title">📡 Channel Guide</p>',
          '<div class="snx-tv-guide-grid" id="snxTvGuideGrid">',
            '<div style="color:#3a6a9a;font-size:13px;padding:10px 2px;">Loading channels…</div>',
          '</div>',
        '</div>',

        /* ── Founder Studio Bar (player view) ── */
        '<div class="snx-tv-studio-bar" id="snxTvStudioBarPlayer" style="display:none;">',
          '<span class="snx-tv-studio-label">👑 Founder Tools</span>',
          '<button class="snx-tv-studio-toggle-btn" id="snxTvStudioToggleBtnPlayer" onclick="window.SNXTv.toggleStudio()">📺 TV Studio</button>',
        '</div>',

      '</div>',
      /* end player view */

      /* ── Studio Panel (shared, outside views) ── */
      '<div class="snx-tv-studio-panel" id="snxTvStudioPanel">',

        /* Tabs */
        '<div class="snx-tv-studio-tabs">',
          '<button class="snx-tv-studio-tab active" data-tab="library" onclick="window.SNXTv.switchStudioTab(\'library\')">📚 Media Library</button>',
          '<button class="snx-tv-studio-tab" data-tab="channel-content" onclick="window.SNXTv.switchStudioTab(\'channel-content\')">📋 Channel Content</button>',
          '<button class="snx-tv-studio-tab" data-tab="channels" onclick="window.SNXTv.switchStudioTab(\'channels\')">📺 Channels</button>',
          '<button class="snx-tv-studio-tab" data-tab="submissions" onclick="window.SNXTv.switchStudioTab(\'submissions\')">📥 Submissions <span id="snxTvReviewBadge" style="display:none;background:#ff4d6d;color:#fff;border-radius:9px;padding:1px 7px;font-size:11px;margin-left:4px;"></span></button>',
          '<button class="snx-tv-studio-tab" data-tab="schedule" onclick="window.SNXTv.switchStudioTab(\'schedule\')">🗓 Schedule</button>',
          '<button class="snx-tv-studio-tab" data-tab="live" onclick="window.SNXTv.switchStudioTab(\'live\')">🔴 Live</button>',
        '</div>',

        /* ══ MEDIA LIBRARY PANE ══ */
        '<div class="snx-tv-studio-pane active" data-pane="library">',

          /* Upload buttons */
          '<div style="display:flex;gap:8px;margin-bottom:14px;flex-wrap:wrap;">',
            '<button class="snx-tv-btn snx-tv-btn-success" onclick="window.SNXTv.libUploadAudio()">🎵 Upload Music / Audio</button>',
            '<button class="snx-tv-btn snx-tv-btn-primary" onclick="window.SNXTv.libUploadVideo()">🎬 Upload Video</button>',
          '</div>',

          /* Filter & search bar */
          '<div style="display:flex;gap:6px;margin-bottom:10px;flex-wrap:wrap;align-items:center;">',
            '<button class="snx-tv-lib-filter-btn active" data-filter="all" onclick="window.SNXTv.libSetFilter(\'all\')">All</button>',
            '<button class="snx-tv-lib-filter-btn" data-filter="audio" onclick="window.SNXTv.libSetFilter(\'audio\')">🎵 Music</button>',
            '<button class="snx-tv-lib-filter-btn" data-filter="video" onclick="window.SNXTv.libSetFilter(\'video\')">🎬 Video</button>',
            '<input id="snxTvLibSearch" placeholder="Search…" style="flex:1;min-width:120px;" ' +
              'oninput="window.SNXTv.libSetSearch(this.value)">',
          '</div>',

          /* Bulk action bar (hidden when nothing selected) */
          '<div id="snxTvLibBulkBar" style="display:none;background:rgba(0,174,239,0.08);border:1px solid rgba(0,174,239,0.25);border-radius:8px;padding:8px 12px;margin-bottom:10px;align-items:center;gap:10px;">',
            '<span id="snxTvLibSelCount" style="font-size:13px;color:#c8e8ff;"></span>',
            '<button class="snx-tv-btn snx-tv-btn-success" onclick="window.SNXTv.libBulkAddToChannel()">+ Add to Channel</button>',
          '</div>',

          /* Library list */
          '<ul class="snx-tv-media-list" id="snxTvLibraryList" style="max-height:480px;overflow-y:auto;"></ul>',
        '</div>',

        /* ══ CHANNEL CONTENT PANE ══ */
        '<div class="snx-tv-studio-pane" data-pane="channel-content">',
          '<p style="font-size:12px;color:#5a8aaa;margin:0 0 10px;">Select a channel to view and reorder its assigned media.</p>',
          '<div id="snxTvChContentLabel" style="font-size:13px;font-weight:600;color:#4a7a9a;margin-bottom:10px;padding:8px 10px;background:rgba(0,20,50,0.5);border:1px solid rgba(0,174,239,0.15);border-radius:8px;">',
            'Select a channel below.',
          '</div>',
          '<div id="snxTvChContentPicker" style="margin-bottom:14px;"></div>',
          '<div style="display:flex;align-items:center;gap:10px;margin-bottom:10px;flex-wrap:wrap;">',
            '<p style="font-size:11px;color:#4a7a9a;margin:0;font-weight:700;letter-spacing:.5px;text-transform:uppercase;flex:1;" id="snxTvChContentTitle">Select a channel above</p>',
            '<button class="snx-tv-btn snx-tv-btn-success" id="snxTvChContentAddBtn" style="display:none;" onclick="window.SNXTv.chContentAddFromLibrary()">+ Add from Library</button>',
          '</div>',
          '<div class="snx-tv-status" id="snxTvChContentStatus"></div>',
          '<ul class="snx-tv-media-list" id="snxTvChContentList"></ul>',
        '</div>',

        /* ══ CHANNELS MANAGEMENT PANE ══ */
        '<div class="snx-tv-studio-pane" data-pane="channels">',
          /* ── Shadow Nexus Network (24/7 shared broadcast) ── */
          '<div class="snx-tv-create-ch-form" id="snxTvNetworkBox" style="margin-bottom:14px;">',
            '<div style="font-size:12px;font-weight:800;color:#00AEEF;letter-spacing:.5px;text-transform:uppercase;margin-bottom:6px;">📡 Shadow Nexus Network</div>',
            '<p style="font-size:12px;color:#5a8aaa;margin:0 0 10px;">Every viewer sees the same moment on each channel, like real TV. ',
              'Set up creates the 5 network channels (safe to run again) and starts the broadcast clock.</p>',
            '<button class="snx-tv-btn snx-tv-btn-success" onclick="window.SNXTv.studioSetupNetwork()" style="width:100%;padding:8px;margin-bottom:6px;">Set up the 5 network channels</button>',
            '<button class="snx-tv-btn snx-tv-btn-primary" onclick="window.SNXTv.studioScanDurations()" style="width:100%;padding:8px;margin-bottom:6px;">Measure missing media lengths</button>',
            '<button class="snx-tv-btn" id="snxTvPublicBtn" onclick="window.SNXTv.studioTogglePublic()" style="width:100%;padding:8px;">…</button>',
            '<div class="snx-tv-status" id="snxTvNetworkStatus"></div>',
          '</div>',
          '<p style="font-size:12px;color:#5a8aaa;margin:0 0 12px;">Create and manage TV channels.</p>',
          '<div class="snx-tv-create-ch-form">',
            '<label style="font-size:11px;font-weight:700;color:#5a8aaa;letter-spacing:.5px;text-transform:uppercase;">New Channel Name</label>',
            '<input id="snxTvNewChName" placeholder="e.g. Shadow Nexus TV" style="margin:4px 0 8px;">',
            '<label style="font-size:11px;font-weight:700;color:#5a8aaa;letter-spacing:.5px;text-transform:uppercase;">Description (optional)</label>',
            '<input id="snxTvNewChDesc" placeholder="Short description" style="margin:4px 0 10px;">',
            '<button class="snx-tv-btn snx-tv-btn-success" onclick="window.SNXTv.studioCreateChannel()" style="width:100%;padding:8px;">Create Channel</button>',
            '<div class="snx-tv-status" id="snxTvCreateChStatus"></div>',
          '</div>',
          '<p style="font-size:11px;color:#4a7a9a;margin:14px 0 8px;font-weight:700;letter-spacing:.5px;text-transform:uppercase;">Your Channels</p>',
          '<ul class="snx-tv-ch-list" id="snxTvStudioChList"></ul>',
          '<div class="snx-tv-status" id="snxTvDeleteChStatus"></div>',
        '</div>',

        /* ══ SUBMISSIONS (Founder Approval Studio — snx-tv-review.js) ══ */
        '<div class="snx-tv-studio-pane" data-pane="submissions">',
          '<div id="snxTvReviewRoot"><div style="color:#4a7a9a;font-size:13px;">Loading…</div></div>',
        '</div>',

        /* ══ SCHEDULE (premieres — snx-tv-schedule.js) ══ */
        '<div class="snx-tv-studio-pane" data-pane="schedule">',
          '<div id="snxTvScheduleRoot"><div style="color:#4a7a9a;font-size:13px;">Loading…</div></div>',
        '</div>',

        /* ══ LIVE (feature a live broadcast — snx-tv-live.js) ══ */
        '<div class="snx-tv-studio-pane" data-pane="live">',
          '<div id="snxTvLiveRoot"><div style="color:#4a7a9a;font-size:13px;">Loading…</div></div>',
        '</div>',

      '</div>', /* end studio panel */

      /* ══ UPLOAD OVERLAY ══ */
      '<div id="snxTvUploadOverlay" style="display:none;position:fixed;inset:0;z-index:9998;background:rgba(2,8,18,0.88);align-items:center;justify-content:center;">',
        '<div style="background:#06101e;border:1px solid rgba(0,174,239,0.35);border-radius:14px;padding:24px;width:100%;max-width:440px;box-sizing:border-box;position:relative;">',
          '<button onclick="window.SNXTv.closeUploadOverlay()" style="position:absolute;top:12px;right:14px;background:none;border:none;color:#5a8aaa;font-size:18px;cursor:pointer;">✕</button>',
          '<h3 style="color:#c8e8ff;margin:0 0 16px;font-size:15px;">Upload to Media Library</h3>',
          '<label style="font-size:11px;font-weight:700;color:#5a8aaa;letter-spacing:.5px;text-transform:uppercase;">Media Type</label>',
          '<select id="snxTvLibUploadKind" style="margin:4px 0 10px;">',
            '<option value="audio">Music / Audio</option>',
            '<option value="video">Video</option>',
            '<option value="image">Artwork / Image</option>',
          '</select>',
          '<label style="font-size:11px;font-weight:700;color:#5a8aaa;letter-spacing:.5px;text-transform:uppercase;">Title (optional)</label>',
          '<input id="snxTvLibUploadTitle" placeholder="Title" style="margin:4px 0 8px;">',
          '<label style="font-size:11px;font-weight:700;color:#5a8aaa;letter-spacing:.5px;text-transform:uppercase;">Artist / Creator (optional)</label>',
          '<input id="snxTvLibUploadArtist" placeholder="Artist name" style="margin:4px 0 8px;">',
          '<label style="font-size:11px;font-weight:700;color:#5a8aaa;letter-spacing:.5px;text-transform:uppercase;">File</label>',
          '<input type="file" id="snxTvLibUploadFile" accept="video/*,audio/*,image/*" style="margin:4px 0 10px;color:#c8e8ff;">',
          '<button class="snx-tv-btn snx-tv-btn-success" onclick="window.SNXTv.libDoUpload()" style="width:100%;padding:8px;">Upload to Library</button>',
          '<div class="snx-tv-progress-wrap" id="snxTvLibUploadProgressWrap">',
            '<div class="snx-tv-progress-bar" id="snxTvLibUploadProgressBar"></div>',
          '</div>',
          '<div class="snx-tv-status" id="snxTvLibUploadStatus"></div>',
        '</div>',
      '</div>',

      /* ══ ASSIGN TO CHANNEL OVERLAY ══ */
      '<div id="snxTvAssignOverlay" style="display:none;position:fixed;inset:0;z-index:9998;background:rgba(2,8,18,0.88);align-items:center;justify-content:center;">',
        '<div style="background:#06101e;border:1px solid rgba(0,174,239,0.35);border-radius:14px;padding:24px;width:100%;max-width:400px;box-sizing:border-box;position:relative;">',
          '<button onclick="window.SNXTv.closeAssignDialog()" style="position:absolute;top:12px;right:14px;background:none;border:none;color:#5a8aaa;font-size:18px;cursor:pointer;">✕</button>',
          '<h3 style="color:#c8e8ff;margin:0 0 6px;font-size:15px;">Add to Channel</h3>',
          '<p style="color:#5a8aaa;font-size:13px;margin:0 0 14px;">Adding <strong id="snxTvAssignMediaCount" style="color:#c8e8ff;"></strong> to:</p>',
          '<div id="snxTvAssignChList" style="max-height:260px;overflow-y:auto;margin-bottom:14px;display:flex;flex-direction:column;gap:8px;"></div>',
          '<div style="display:flex;gap:8px;">',
            '<button class="snx-tv-btn snx-tv-btn-success" id="snxTvAssignConfirmBtn" style="flex:1;padding:8px;">Confirm</button>',
            '<button class="snx-tv-btn" id="snxTvAssignCancelBtn" style="padding:8px 14px;">Cancel</button>',
          '</div>',
          '<div id="snxTvAssignStatus" style="margin-top:8px;font-size:13px;min-height:18px;"></div>',
        '</div>',
      '</div>',

      /* ══ PREVIEW OVERLAY ══ */
      '<div id="snxTvPreviewOverlay" style="display:none;position:fixed;inset:0;z-index:9999;background:rgba(2,8,18,0.92);align-items:center;justify-content:center;">',
        '<div style="background:#06101e;border:1px solid rgba(0,174,239,0.35);border-radius:14px;padding:20px;width:100%;max-width:640px;box-sizing:border-box;position:relative;">',
          '<button onclick="window.SNXTv.closePreview()" style="position:absolute;top:12px;right:14px;background:none;border:none;color:#5a8aaa;font-size:18px;cursor:pointer;">✕</button>',
          '<h3 id="snxTvPreviewTitle" style="color:#c8e8ff;margin:0 0 14px;font-size:14px;padding-right:30px;"></h3>',
          '<div id="snxTvPreviewBody"></div>',
        '</div>',
      '</div>',

      /* ══ DELETE CHANNEL CONFIRM OVERLAY ══ */
      '<div id="snxTvDeleteConfirmOverlay" style="display:none;position:fixed;inset:0;z-index:10000;background:rgba(2,8,18,0.92);align-items:center;justify-content:center;">',
        '<div style="background:#06101e;border:1px solid rgba(255,51,68,0.45);border-radius:14px;padding:24px;width:100%;max-width:380px;box-sizing:border-box;position:relative;text-align:center;">',
          '<div style="font-size:32px;margin-bottom:12px;">⚠️</div>',
          '<h3 style="color:#ff5577;margin:0 0 10px;font-size:15px;">Delete Channel?</h3>',
          '<p style="color:#c8e8ff;font-size:13px;margin:0 0 6px;">You are about to delete:</p>',
          '<p style="color:#fff;font-size:14px;font-weight:700;margin:0 0 14px;" id="snxTvDeleteConfirmChName"></p>',
          '<p style="color:#5a8aaa;font-size:12px;margin:0 0 18px;">This removes the channel and all its assignments. Media files in the Library are never deleted.</p>',
          '<div style="display:flex;gap:10px;justify-content:center;">',
            '<button class="snx-tv-btn snx-tv-btn-danger" id="snxTvDeleteConfirmBtn" style="padding:8px 20px;">Yes, Delete</button>',
            '<button class="snx-tv-btn" id="snxTvDeleteCancelBtn" style="padding:8px 20px;">Cancel</button>',
          '</div>',
        '</div>',
      '</div>',

      /* ══ LIBRARY PICKER OVERLAY (add items to channel from Channel Content tab) ══ */
      '<div id="snxTvLibPickerOverlay" style="display:none;position:fixed;inset:0;z-index:10000;background:rgba(2,8,18,0.92);align-items:center;justify-content:center;">',
        '<div style="background:#06101e;border:1px solid rgba(0,174,239,0.35);border-radius:14px;padding:24px;width:100%;max-width:440px;box-sizing:border-box;position:relative;">',
          '<h3 style="color:#c8e8ff;margin:0 0 6px;font-size:15px;">Add from Library</h3>',
          '<p style="color:#5a8aaa;font-size:13px;margin:0 0 14px;">Adding to: <strong id="snxTvLibPickerChName" style="color:#c8e8ff;"></strong></p>',
          '<div id="snxTvLibPickerList" style="max-height:320px;overflow-y:auto;margin-bottom:14px;display:flex;flex-direction:column;gap:8px;"></div>',
          '<div style="display:flex;gap:8px;">',
            '<button class="snx-tv-btn snx-tv-btn-success" id="snxTvLibPickerConfirmBtn" style="flex:1;padding:8px;">Add Selected</button>',
            '<button class="snx-tv-btn" id="snxTvLibPickerCancelBtn" style="padding:8px 14px;">Cancel</button>',
          '</div>',
          '<div id="snxTvLibPickerStatus" style="margin-top:8px;font-size:13px;min-height:18px;"></div>',
        '</div>',
      '</div>',

    ].join('');

    /* ── Wire media element events ── */
    const vid = _el('snxTvVideo');
    const aud = _el('snxTvAudio');

    function _wireMediaEl(el) {
      el.addEventListener('loadedmetadata', () => {
        // Duration is now known — update HUD immediately
        _tickHud(el);
        const curItem = _curItem();
        const curIsEl = !!curItem && ((curItem.mediaKind === 'video')
          ? el === _getVideoEl()
          : el === _getAudioEl());
        // Founder's player teaches the library each item's real length so
        // the shared broadcast clock can include it.
        if (curIsEl && isFinite(el.duration)) _backfillDuration(curItem, el.duration);
        // If a restore seek is pending for this element, apply it now that
        // the browser knows the track duration and can accept a seek.
        if (_restoreSeekPending) {
          const item = curItem;
          const isSameEl = curIsEl;
          if (isSameEl) {
            const seekTo = _restoreSeekTime;
            _restoreSeekPending = false;
            _restoreSeekTime = 0;
            _restoreSeekMediaId = null;
            if (seekTo > 0 && seekTo < (el.duration || Infinity)) {
              console.log(LOG, 'seeking to saved position', seekTo + 's');
              el.currentTime = seekTo;
            }
          }
        }
      });
      el.addEventListener('durationchange', () => {
        _tickHud(el);
      });
      el.addEventListener('timeupdate', () => {
        _tickHud(el);
        // Clear loading state once time starts moving
        if (_playState === 'loading' && el.currentTime > 0) {
          _setPlayState('playing');
        }
        // Update in-memory checkpoint data; the interval timer does the actual write
        // so we avoid a localStorage write on every tick (~4 Hz).
      });
      el.addEventListener('play', () => {
        // 'play' fires when play() is called — not yet necessarily audible
        _pbStartCheckpoint();
      });
      el.addEventListener('playing', () => {
        // 'playing' fires when media actually starts rendering frames/audio
        _setPlayState('playing');
        _autoplayBlocked = false;
        _hidePlayOverlay();
      });
      el.addEventListener('pause', () => {
        if (_playState !== 'blocked' && _playState !== 'waiting') {
          _setPlayState('paused');
        }
        // Write a checkpoint on pause so we capture the exact position
        _pbCheckpoint();
      });
      el.addEventListener('ended', () => {
        if (!_isCurrentEl(el)) return;   // stale event from a replaced item
        _pbStopCheckpoint();
        _setPlayState('ended');
        _advanceQueue();
      });
      el.addEventListener('error', () => {
        if (!el.getAttribute('src') || !_isCurrentEl(el)) return; // src cleared on purpose / stale
        const err = el.error;
        console.warn(LOG, el.tagName, 'media error',
          err ? 'code=' + err.code + ' ' + err.message : '(unknown)');
        _pbStopCheckpoint();
        _setPlayState('failed');
        if (_advanceTimer !== null) clearTimeout(_advanceTimer);
        _advanceTimer = setTimeout(_advanceQueue, 2000);
      });
      el.addEventListener('waiting', () => {
        // Buffering stall — keep showing what state we were in unless loading
        if (_playState === 'playing') _setPlayState('loading');
      });
      el.addEventListener('canplay', () => {
        if (_playState === 'loading') _setPlayState('playing');
      });
    }

    if (vid) _wireMediaEl(vid);
    if (aud) _wireMediaEl(aud);

    const btn = _el('snxTvPlayBtn');
    if (btn) btn.addEventListener('click', _onPlayOverlayClick);

    /* Wire upload file-input onchange: auto-sync the Media Type <select>
       whenever a file is chosen so the UI always reflects the actual file kind.
       The <select> can still be overridden manually for application/octet-stream
       files that browsers report without a specific MIME. */
    const uploadFile = _el('snxTvLibUploadFile');
    const uploadKind = _el('snxTvLibUploadKind');
    if (uploadFile && uploadKind) {
      uploadFile.addEventListener('change', () => {
        const f = uploadFile.files && uploadFile.files[0];
        if (!f) return;
        const detected = _kindFromMime(f.type);
        if (detected) {
          uploadKind.value = detected;
        } else if (f.type && f.type !== 'application/octet-stream') {
          // MIME present but not recognised — warn but don't block yet
          _showStatus('snxTvLibUploadStatus',
            'Warning: unrecognised file type "' + f.type + '". Verify the Media Type above is correct.',
            'err');
        }
      });
    }
  }

  /* ════════════════════════════════════════════════════════════
     PAGE LIFECYCLE
  ════════════════════════════════════════════════════════════ */

  function _pageOpen() {
    if (!global._snxFirestore || !global._snxFirestore.db) {
      console.error(LOG, 'Firestore not available — ensure firebase-config.js is loaded');
      return;
    }

    _ensurePageDom();
    _syncClock();

    const _open = () => {
      if (_activeChannel && _mediaQueue.length > 0 && !_playing) {
        // Viewer is returning to a channel they already selected — re-join
        // the station timeline rather than rebuilding all subscriptions.
        // This is equivalent to Radio's pageEnter() → _joinTimeline().
        console.log(LOG, 'pageOpen — viewer returning to', _activeChannel.name, ', re-joining timeline');
        _liveHook();
        _joinTimeline();
        return;
      }
      _subscribeChannels();
      if (_isFounder()) {
        _showStudioBar();
        _subscribeLibrary();
        _subscribeAllChItems();
        if (global.SNXTvReview) global.SNXTvReview.startBadge();
      } else {
        _hideStudioBar();
      }
    };

    if (global._snxOnAuthReady) {
      global._snxOnAuthReady(_open);
    } else {
      _open();
    }
  }

  /**
   * _pageEnter() — lightweight re-join called when the viewer returns to tvPage.
   *
   * Mirrors SNXRadio.pageEnter(): does NOT rebuild subscriptions or recreate DOM.
   * Re-computes the authoritative station position from the saved checkpoint
   * and resumes playback from there.
   *
   * The SPA (index.html navTo) may call pageOpen() every visit; this function
   * is the internal path reached from _pageOpen() when the channel is already
   * active and the queue is loaded.
   */
  function _joinTimeline() {
    if (!_activeChannel || _mediaQueue.length === 0) return;
    if (_playing) return; // already playing — nothing to do
    if (_tvView !== 'player') return; // the home screen stays silent

    if (_bcApplyTarget('rejoin')) { _playItem(_curItem()); return; }

    const saved  = _pbLoad();
    let   target = null;

    if (saved && saved.channelId === _activeChannel.id) {
      target = _pbTimeline(saved, _mediaQueue);
    }

    if (target) {
      _queueIdx = target.idx;
      _restoreSeekPending = target.positionSec > 0;
      _restoreSeekTime    = target.positionSec;
      console.log(LOG, 'joinTimeline — item:', _curItem().title || _curItem().id,
        'idx:', target.idx, 'pos:', target.positionSec.toFixed(1) + 's');
    } else {
      // No valid checkpoint — start from index 0
      _queueIdx = 0;
      _restoreSeekPending = false;
      _restoreSeekTime    = 0;
      console.log(LOG, 'joinTimeline — no checkpoint, starting from idx 0');
    }

    _playItem(_curItem());
  }

  function _pageLeave() {
    // Capture final position BEFORE stopping playback (which clears the src)
    _pbCheckpoint();
    _pbStopCheckpoint();
    _stopPlayback();
    _stopVizAnimation();
    try { if (global.SNXTvLive) global.SNXTvLive.setChannel(null); } catch (_) {}
    console.log(LOG, 'pageLeave — local playback stopped, station state preserved in localStorage');
  }

  function _pageDestroy() {
    _pbCheckpoint();
    _pbStopCheckpoint();
    _stopPlayback();
    if (_channelsUnsub)   { _channelsUnsub();   _channelsUnsub   = null; }
    if (_chItemsUnsub)    { _chItemsUnsub();    _chItemsUnsub    = null; }
    if (_premUnsub)       { _premUnsub();       _premUnsub       = null; }
    if (_premTimer !== null) { clearTimeout(_premTimer); _premTimer = null; }
    if (_libraryUnsub)    { _libraryUnsub();    _libraryUnsub    = null; }
    if (_chContentUnsub)  { _chContentUnsub();  _chContentUnsub  = null; }
    if (_allChItemsUnsub) { _allChItemsUnsub(); _allChItemsUnsub = null; }
    if (_studioMediaUnsub){ _studioMediaUnsub(); _studioMediaUnsub = null; }
    _stopVizAnimation();
  }

  /* ════════════════════════════════════════════════════════════
     INIT
  ════════════════════════════════════════════════════════════ */

  function _init() {
    console.log(LOG, 'module loaded', BUILD);
    // Phones freeze timers in the background — when the viewer comes back,
    // re-sync the clock and jump to where the station is now.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible' || !_playing) return;
      _syncClock(true).then(_driftCheck);
    });
  }

  /* ════════════════════════════════════════════════════════════
     PUBLIC API
  ════════════════════════════════════════════════════════════ */

  global.SNXTv = {
    /* Navigation lifecycle */
    pageOpen:    _pageOpen,
    pageLeave:   _pageLeave,
    pageDestroy: _pageDestroy,
    /* pageEnter: lightweight re-join for SPAs that track enter/leave separately */
    pageEnter:   _joinTimeline,

    /* Viewer navigation */
    selectChannel:  _selectChannel,
    watchChannel:   _watchChannel,
    openChannel:    _openChannel,
    openCreator:    _openCreator,
    /* Scheduling helpers (used by snx-tv-schedule.js) */
    _epochForEdit,
    _fmtClock,
    getChannels:    () => _channels.slice(),
    getLibrary:     () => _libraryAll.slice(),
    showHomeView:   _showHomeView,
    showPlayerView: _showPlayerView,
    toggleGuide:    _toggleGuide,
    toggleFullscreen: _toggleFullscreen,

    /* Studio top-level */
    toggleStudio:    _toggleStudio,
    switchStudioTab: _switchStudioTab,

    /* Library tab */
    libUploadAudio:       _libUploadAudio,
    libUploadVideo:       _libUploadVideo,
    libDoUpload:          _libDoUpload,
    libSetFilter:         _libSetFilter,
    libSetSearch:         _libSetSearch,
    libToggleSelect:      _libToggleSelect,
    libPreview:           _libPreview,
    libEditTitle:         _libEditTitle,
    libAddToChannel:      _libAddToChannel,
    libBulkAddToChannel:  _libBulkAddToChannel,
    libDeleteMedia:       _libDeleteMedia,
    closeUploadOverlay:   _closeUploadOverlay,
    closePreview:         _closePreview,

    /* Assign dialog */
    closeAssignDialog: _closeAssignDialog,

    /* Network (shared broadcast) */
    studioSetupNetwork:   _studioSetupNetwork,
    studioScanDurations:  _studioScanDurations,
    studioTogglePublic:   _studioTogglePublic,
    /* Exposed for diagnostics / tests — pure function, no side effects */
    _bcTimeline:          _bcTimeline,
    _serverNow:           _serverNow,

    /* Channel content tab */
    studioSelectChannelContent: _studioSelectChannelContent,
    studioOpenChannelContent:   _studioOpenChannelContent,
    chContentMoveUp:          _chContentMoveUp,
    chContentMoveDown:        _chContentMoveDown,
    chContentRemove:          _chContentRemove,
    chContentAddFromLibrary:  _chContentAddFromLibrary,

    /* Channels tab */
    studioCreateChannel:       _studioCreateChannel,
    studioDeleteChannel:       _studioDeleteChannel,
    closeDeleteConfirmDialog:  _closeDeleteConfirmDialog,

    /* Diagnostics */
    getBuild:       () => BUILD,
    getChannels:    () => _channels,
    getQueue:       () => _mediaQueue,
    getLibrary:     () => _libraryAll,
    getCheckpoint:  () => _pbLoad(),
    /* Test the timeline calculation — e.g. SNXTv.testTimeline() from console */
    testTimeline: () => {
      const saved = _pbLoad();
      const result = saved && _activeChannel && saved.channelId === _activeChannel.id
        ? _pbTimeline(saved, _mediaQueue)
        : null;
      console.log(LOG, 'testTimeline — checkpoint:', saved, 'result:', result);
      return { checkpoint: saved, result };
    },

    /**
     * SNXTv.diag() — run from the browser console to get the full audio
     * pipeline state without exposing sensitive URL tokens.
     *
     * Usage:  copy(JSON.stringify(SNXTv.diag(), null, 2))
     */
    diag() {
      const aud = _el('snxTvAudio');
      const vid = _el('snxTvVideo');

      function redactUrl(u) {
        if (!u) return '(empty)';
        try {
          const url = new URL(u);
          // Remove any query-string tokens (e.g. Supabase signed URLs)
          if (url.search) url.search = '?[redacted]';
          return url.toString();
        } catch (_) { return u.slice(0, 80) + (u.length > 80 ? '…' : ''); }
      }

      function elDiag(el, name) {
        if (!el) return { error: name + ' element not found in DOM' };
        return {
          tag:          el.tagName,
          src:          redactUrl(el.src),
          currentSrc:   redactUrl(el.currentSrc),
          readyState:   el.readyState,    // 0=HAVE_NOTHING 1=HAVE_METADATA 2=HAVE_CURRENT_DATA 3=HAVE_FUTURE_DATA 4=HAVE_ENOUGH_DATA
          networkState: el.networkState,  // 0=EMPTY 1=IDLE 2=LOADING 3=NO_SOURCE
          currentTime:  el.currentTime,
          duration:     el.duration,
          paused:       el.paused,
          ended:        el.ended,
          muted:        el.muted,
          volume:       el.volume,
          error:        el.error ? { code: el.error.code, message: el.error.message } : null,
        };
      }

      const savedPb = _pbLoad();
      const tlResult = (savedPb && _activeChannel && savedPb.channelId === _activeChannel.id)
        ? _pbTimeline(savedPb, _mediaQueue)
        : null;

      const report = {
        build:          BUILD,
        playState:      _playState,
        playing:        _playing,
        autoplayBlocked: _autoplayBlocked,
        queueLength:    _mediaQueue.length,
        queueIdx:       _queueIdx,
        currentItem:    _curItem()
          ? { title: _curItem().title, mediaKind: _curItem().mediaKind,
              url: redactUrl(_curItem().url) }
          : null,
        activeChannel:  _activeChannel ? { id: _activeChannel.id, name: _activeChannel.name } : null,
        timeline: {
          checkpoint:  savedPb  ? { mediaId: savedPb.mediaId, currentTime: savedPb.currentTime,
                                    duration: savedPb.duration, savedSecsAgo: Math.round((Date.now() - savedPb.savedAt) / 1000) } : null,
          computed:    tlResult ? { idx: tlResult.idx, positionSec: +tlResult.positionSec.toFixed(1) } : null,
        },
        audioEl:        elDiag(aud, 'snxTvAudio'),
        videoEl:        elDiag(vid, 'snxTvVideo'),
        webAudio: {
          contextState:  _vizAudioCtx ? _vizAudioCtx.state : 'not created',
          sourceNode:    _vizSource   ? 'present (mediaElement==aud: ' + (_vizSource.mediaElement === aud) + ')' : 'null',
          analyserNode:  _vizAnalyser ? 'present' : 'null',
          vizRunning:    _vizRunning,
        },
      };

      console.log(LOG, 'DIAGNOSTIC REPORT:\n' + JSON.stringify(report, null, 2));
      return report;
    },
  };

  _init();

})(window);
