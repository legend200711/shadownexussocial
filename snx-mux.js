/* ══════════════════════════════════════════════════════════════════════════
   snx-mux.js — MUX-001: video uploads through Mux
   ──────────────────────────────────────────────────────────────────────────
   1. Upload: window.snxMux.upload(file, idToken, opts) asks the worker for a
      Mux direct-upload link, sends the file straight to Mux (with progress),
      and waits until Mux has made the video. It returns the MP4 link
      (https://stream.mux.com/{id}/highest.mp4), which every existing player
      on the site already plays. Any failure throws, and the caller falls
      back to the normal R2 upload.
   2. Playback: any <video> whose source is a Mux MP4 link is switched to the
      Mux adaptive stream (quality follows the viewer's connection): natively
      on Safari / iPhone, with hls.js (served from lib/) elsewhere. If that
      fails the MP4 keeps playing. A Mux poster image is added when the video
      has none.
   Turn off: window.SNX_MUX_OFF = true (before this file loads), or the worker
   variable SNX_MUX = 'off'. Old R2 videos are not touched.
   ══════════════════════════════════════════════════════════════════════════ */
(function () {
  'use strict';
  if (window.snxMux) return;

  var WORKER = 'https://yellow-term-11e6.nthntjrn.workers.dev';
  var HLS_SRC = 'lib/hls.light.min.js?v=1.7.5';
  var MP4_RE = /^https:\/\/stream\.mux\.com\/([A-Za-z0-9]+)\/highest\.mp4(?:[?#].*)?$/;
  var POLL_MS = 2000;
  var READY_WAIT_MS = 180000;   // stream must be playable by then
  var MP4_EXTRA_MS = 60000;     // then wait a little more for the MP4 copy

  function log() { try { console.log.apply(console, ['[SNX-MUX]'].concat([].slice.call(arguments))); } catch (_) {} }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  async function api(method, path, idToken, body) {
    var r = await fetch(WORKER + path, {
      method: method,
      headers: Object.assign({ 'Authorization': 'Bearer ' + idToken }, body ? { 'Content-Type': 'application/json' } : {}),
      body: body ? JSON.stringify(body) : undefined,
    });
    var j = {};
    try { j = await r.json(); } catch (_) {}
    if (!r.ok) { var e = new Error(j.error || ('Mux request failed (' + r.status + ')')); e.status = r.status; throw e; }
    return j;
  }

  function put(url, file, onProgress) {
    return new Promise(function (resolve, reject) {
      var x = new XMLHttpRequest();
      x.open('PUT', url);
      if (file.type) x.setRequestHeader('Content-Type', file.type);
      x.upload.onprogress = function (e) { if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total); };
      x.onload = function () { (x.status >= 200 && x.status < 300) ? resolve() : reject(new Error('Mux upload failed (' + x.status + ')')); };
      x.onerror = function () { reject(new Error('Mux upload network error')); };
      x.ontimeout = function () { reject(new Error('Mux upload timed out')); };
      x.send(file);
    });
  }

  /**
   * @param {File}   file
   * @param {string} idToken   Firebase ID token
   * @param {object} opts      { kind: 'post'|'story'|'message', onProgress(0..1), onStatus(text) }
   * @returns {Promise<{url, key, playbackId, assetId, hlsUrl, posterUrl}>}
   */
  async function upload(file, idToken, opts) {
    opts = opts || {};
    var status = function (t) { try { opts.onStatus && opts.onStatus(t); } catch (_) {} };
    var prog = function (p) { try { opts.onProgress && opts.onProgress(p); } catch (_) {} };
    var start = await api('POST', '/mux/upload', idToken, { kind: opts.kind || 'post', size: file.size });
    log('upload started', start.uploadId);
    status('Uploading video…');
    await put(start.url, file, function (p) { prog(p * 0.9); });
    status('Processing video…');
    var t0 = Date.now(), playableAt = 0, last = null;
    for (;;) {
      await sleep(POLL_MS);
      try { last = await api('GET', '/mux/upload/' + start.uploadId, idToken); }
      catch (e) { if (e.status === 403 || e.status === 404) throw e; continue; }
      if (last.state === 'errored') throw new Error('Mux could not process the video (' + (last.reason || 'error') + ')');
      if (last.state === 'ready') break;
      if (last.state === 'playable') {
        if (!playableAt) { playableAt = Date.now(); prog(0.97); }
        if (Date.now() - playableAt > MP4_EXTRA_MS) break;   // stream works; MP4 copy follows shortly
      }
      if (!playableAt && Date.now() - t0 > READY_WAIT_MS) throw new Error('Mux is taking too long to process the video');
      if (!playableAt) prog(0.9 + Math.min(0.06, (Date.now() - t0) / READY_WAIT_MS * 0.06));
    }
    prog(1);
    log('video ready', last.playbackId, last.state);
    return {
      url: last.mp4Url, key: 'mux/' + last.assetId, playbackId: last.playbackId,
      assetId: last.assetId, hlsUrl: last.hlsUrl, posterUrl: last.posterUrl, mp4Ready: !!last.mp4Ready,
    };
  }

  /* ── Playback upgrade ─────────────────────────────────────────────────── */
  var _hlsPromise = null;
  function loadHls() {
    if (window.Hls) return Promise.resolve(window.Hls);
    if (!_hlsPromise) {
      _hlsPromise = new Promise(function (resolve, reject) {
        var s = document.createElement('script');
        s.src = HLS_SRC; s.async = true;
        s.onload = function () { window.Hls ? resolve(window.Hls) : reject(new Error('hls.js missing')); };
        s.onerror = function () { reject(new Error('hls.js failed to load')); };
        document.head.appendChild(s);
      }).catch(function (e) { _hlsPromise = null; throw e; });
    }
    return _hlsPromise;
  }

  function nativeHls(v) {
    try { return !!v.canPlayType('application/vnd.apple.mpegurl'); } catch (_) { return false; }
  }

  function enhance(v) {
    if (!v || v.tagName !== 'VIDEO' || window.SNX_MUX_OFF) return;
    var src = v.getAttribute('src') || '';
    var m = src.match(MP4_RE);
    if (!m) return;
    var id = m[1];
    if (v._snxMuxId === id) return;
    if (v._snxHls) { try { v._snxHls.destroy(); } catch (_) {} v._snxHls = null; }
    v._snxMuxId = id;
    v.dataset.snxMux = id;
    var mp4 = src, hls = 'https://stream.mux.com/' + id + '.m3u8';
    v._snxMp4 = mp4;
    if (!v.getAttribute('poster')) v.setAttribute('poster', 'https://image.mux.com/' + id + '/thumbnail.webp?width=640');

    if (nativeHls(v)) {
      // Safari / iPhone: native adaptive stream; MP4 stays as the fallback.
      var back = function () {
        v.removeEventListener('error', back);
        if (v.currentSrc && v.currentSrc.indexOf('.m3u8') !== -1) { log('stream failed, MP4 instead', id); v._snxMuxId = id; v.src = mp4; }
      };
      v.addEventListener('error', back);
      v._snxMuxSet = true; v.src = hls; v._snxMuxSet = false;
      return;
    }
    if (!window.MediaSource && !window.ManagedMediaSource) return;   // MP4 plays as it is
    loadHls().then(function (Hls) {
      if (v._snxMuxId !== id || !Hls.isSupported()) return;
      var h = new Hls({ capLevelToPlayerSize: true, startLevel: -1, maxBufferLength: 20 });
      var failed = false;
      h.on(Hls.Events.ERROR, function (_, d) {
        if (!d || !d.fatal || failed) return;
        failed = true;
        log('stream failed, MP4 instead', id, d.details);
        try { h.destroy(); } catch (_) {}
        if (v._snxHls === h) v._snxHls = null;
        v._snxMuxSet = true; v.src = mp4; v._snxMuxSet = false;
      });
      v._snxHls = h;
      v._snxMuxSet = true;
      h.loadSource(hls);
      h.attachMedia(v);
      v._snxMuxSet = false;
    }).catch(function (e) { log('stream player unavailable — MP4 plays', e && e.message); });
  }

  function scan(root) {
    if (!root) return;
    if (root.tagName === 'VIDEO') { enhance(root); return; }
    if (root.querySelectorAll) { var l = root.querySelectorAll('video[src*="stream.mux.com"]'); for (var i = 0; i < l.length; i++) enhance(l[i]); }
  }

  function start() {
    scan(document.body);
    var mo = new MutationObserver(function (list) {
      for (var i = 0; i < list.length; i++) {
        var r = list[i];
        if (r.type === 'attributes') { if (!r.target._snxMuxSet) enhance(r.target); continue; }
        for (var j = 0; j < r.addedNodes.length; j++) { var n = r.addedNodes[j]; if (n.nodeType === 1) scan(n); }
        for (var k = 0; k < r.removedNodes.length; k++) {
          var d = r.removedNodes[k];
          if (d.nodeType !== 1) continue;
          var vids = d.tagName === 'VIDEO' ? [d] : (d.querySelectorAll ? d.querySelectorAll('video') : []);
          for (var q = 0; q < vids.length; q++) {
            var vv = vids[q];
            if (!vv._snxHls) continue;
            // gone for good (not just moved)? free the stream player
            (function (el) { setTimeout(function () {
              if (el.isConnected || !el._snxHls) return;
              try { el._snxHls.destroy(); } catch (_) {}
              el._snxHls = null; el._snxMuxId = null;
              el.preload = 'none';
              if (el._snxMp4) el.setAttribute('src', el._snxMp4);   // upgraded again if put back
            }, 3000); })(vv);
          }
        }
      }
    });
    mo.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] });
  }

  window.snxMux = { upload: upload, enhance: enhance, isMuxUrl: function (u) { return MP4_RE.test(u || ''); } };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
