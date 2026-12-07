/**
 * snx-tv-submit.js — Shadow Nexus TV · Member Submissions
 * Build: SNS-2026-TV-MODERATE-001
 *
 * Lets members send a video, a funny clip or a song to Shadow Nexus TV.
 * Every submission starts as status:'pending' and is NEVER broadcast until
 * the Founder approves it (Founder Approval Studio — Phase 3).
 *
 * Flow:
 *   1. Member picks a type, a file, a title and a requested channel, and
 *      confirms they own the content.
 *   2. The file is checked locally (type, size, length) BEFORE uploading.
 *   3. Upload goes through the existing chunked Worker endpoints
 *      (/upload-chunk + /upload-complete) into submissions/{uid}/… — the
 *      Worker only accepts keys inside the caller's own namespace and never
 *      loads the whole file into memory.
 *   4. A /tv_submissions/{id} document is written with status:'pending'.
 *
 * Limits: 5 submissions per member per day (UTC), counted in
 * /tv_submit_quota/{uid} which Firestore rules require to be bumped in the
 * same batch as the submission.  Suspended members cannot submit.
 *
 * Members can see their own submissions and withdraw one that is still
 * pending (the uploaded file is deleted too).  Nothing here writes to tv_library / tv_channel_items, so a
 * submission cannot reach a broadcast playlist on its own.
 *
 * Public API (window.SNXTvSubmit):
 *   open()   — show the submission sheet
 *   close()  — hide it
 *
 * Does NOT touch: TV playback, Radio, messaging, profiles, Live.
 * Fully removable: delete this file and its loader / SW entries.
 */

'use strict';

(function (global) {

  const VERSION  = 'SNS-2026-TV-MODERATE-001';
  const WORKER   = 'https://yellow-term-11e6.nthntjrn.workers.dev';
  const COL_SUBS = 'tv_submissions';
  const COL_QUOTA = 'tv_submit_quota';
  const DAILY_LIMIT = 5;            // must match firestore.rules
  const DAY_MS   = 86400000;
  const LOG      = '[SNX-TV-SUBMIT]';
  const MB       = 1024 * 1024;
  const CHUNK    = 8 * MB;          // R2 multipart parts must be ≥ 5 MiB
  const MAX_RETRIES = 3;            // per chunk — helps on mobile data

  /* Channel ids match the network channels created in snx-tv.js */
  const CHANNELS = {
    'nexus-live': 'Shadow Nexus Live',
    'music':      'Shadow Music TV',
    'funny':      'Shadow Funny TV',
    'gaming':     'Shadow Gaming TV',
    'creator':    'Shadow Creator TV',
  };

  /* Submission types and their limits */
  const KINDS = {
    clip: {
      label: '😂 Funny clip', mediaKind: 'video', maxBytes: 500 * MB, maxSec: 10 * 60,
      accept: 'video/*', channels: ['funny', 'nexus-live', 'gaming', 'creator'], defaultChannel: 'funny',
      hint: 'Video up to 10 minutes and 500 MB.',
    },
    video: {
      label: '🎬 Video', mediaKind: 'video', maxBytes: 2048 * MB, maxSec: 60 * 60,
      accept: 'video/*', channels: ['creator', 'gaming', 'music', 'funny', 'nexus-live'], defaultChannel: 'creator',
      hint: 'Video up to 60 minutes and 2 GB.',
    },
    song: {
      label: '🎵 Song', mediaKind: 'audio', maxBytes: 200 * MB, maxSec: 20 * 60,
      accept: 'audio/*', channels: ['music'], defaultChannel: 'music',
      hint: 'Audio up to 20 minutes and 200 MB. Songs play on Shadow Music TV.',
    },
  };

  const STATUS_LABEL = {
    pending:  { text: '⏳ Waiting for review', color: '#c9a227' },
    approved: { text: '✅ Approved',           color: '#3ddc84' },
    rejected: { text: '✖ Not accepted',        color: '#ff6b6b' },
    removed:  { text: '🚫 Removed',            color: '#ff6b6b' },
  };

  let _kind = 'clip';
  let _busy = false;
  let _mineUnsub = null;
  let _mineKeys = {};               // submission id → storage key (for withdraw cleanup)

  /* ── helpers ─────────────────────────────────────────────── */

  function _fs()  { return global._snxFirestore || {}; }
  function _db()  { return _fs().db; }
  function _el(id) { return document.getElementById(id); }
  function _auth() { return global.auth || global._snxAuth || null; }
  function _user() { const a = _auth(); return a && a.currentUser; }
  function _esc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function _fmtBytes(b) { return b >= 1024 * MB ? (b / 1024 / MB).toFixed(1) + ' GB' : Math.round(b / MB) + ' MB'; }
  function _fmtTime(s) {
    s = Math.round(s || 0);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0');
  }
  function _rid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 10); }
  function _status(msg, type) {
    const el = _el('snxTvSubStatus');
    if (!el) return;
    el.textContent = msg || '';
    el.style.color = type === 'err' ? '#ff8080' : type === 'ok' ? '#3ddc84' : '#8fc4e8';
  }

  /** Read media length without playing it. Resolves seconds or null. */
  function _probeDuration(file, mediaKind) {
    return new Promise(resolve => {
      let url;
      try { url = URL.createObjectURL(file); } catch (_) { resolve(null); return; }
      const el = document.createElement(mediaKind === 'audio' ? 'audio' : 'video');
      el.preload = 'metadata';
      el.muted = true;
      let done = false;
      const fin = v => {
        if (done) return; done = true;
        try { el.removeAttribute('src'); el.load(); } catch (_) {}
        try { URL.revokeObjectURL(url); } catch (_) {}
        resolve(v);
      };
      el.addEventListener('loadedmetadata', () => fin(isFinite(el.duration) && el.duration > 0 ? Math.round(el.duration * 10) / 10 : null));
      el.addEventListener('error', () => fin(null));
      setTimeout(() => fin(null), 20000);
      el.src = url;
    });
  }

  /* ── chunked upload with per-chunk retry ─────────────────── */

  async function _post(path, fd, token) {
    const res = await fetch(WORKER + path, { method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: fd });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      const err = new Error(body.error || ('Upload failed (' + res.status + ')'));
      err.status = res.status;
      throw err;
    }
    return res.json();
  }

  async function _chunkedUpload(file, key, onProgress) {
    const user = _user();
    const total = Math.max(1, Math.ceil(file.size / CHUNK));
    const uploadId = _rid();
    for (let i = 0; i < total; i++) {
      let attempt = 0;
      for (;;) {
        try {
          // Fresh token each chunk — long uploads can outlive a token
          const token = await user.getIdToken();
          const fd = new FormData();
          fd.append('uploadId', uploadId);
          fd.append('chunkIndex', String(i));
          fd.append('totalChunks', String(total));
          fd.append('chunk', file.slice(i * CHUNK, (i + 1) * CHUNK), file.name);
          await _post('/upload-chunk', fd, token);
          break;
        } catch (e) {
          // 4xx (except 408/429) will not get better on retry
          if (e.status && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429) throw e;
          if (++attempt > MAX_RETRIES) throw e;
          await new Promise(r => setTimeout(r, 1000 * Math.pow(2, attempt)));
        }
      }
      onProgress(Math.round(((i + 1) / total) * 92));
    }
    const token = await user.getIdToken();
    const fd2 = new FormData();
    fd2.append('uploadId', uploadId);
    fd2.append('totalChunks', String(total));
    fd2.append('key', key);
    fd2.append('fileName', file.name);
    fd2.append('fileType', file.type || 'application/octet-stream');
    fd2.append('fileSize', String(file.size));
    const out = await _post('/upload-complete', fd2, token);
    onProgress(100);
    return out; // { url, key }
  }

  /* ── DOM ─────────────────────────────────────────────────── */

  function _ensureDom() {
    if (_el('snxTvSubSheet')) return;
    const style = document.createElement('style');
    style.id = 'snxTvSubStyle';
    style.textContent = [
      '#snxTvSubSheet{position:fixed;inset:0;z-index:10050;display:none;align-items:flex-end;justify-content:center;background:rgba(2,8,18,.82);}',
      '#snxTvSubSheet.open{display:flex;}',
      '@media(min-width:700px){#snxTvSubSheet{align-items:center;}}',
      '.snx-tvs-card{background:#06101e;border:1px solid rgba(0,174,239,.35);border-radius:16px 16px 0 0;width:100%;max-width:520px;max-height:92vh;overflow-y:auto;padding:18px 18px calc(18px + env(safe-area-inset-bottom));box-sizing:border-box;color:#c8e8ff;font-size:14px;}',
      '@media(min-width:700px){.snx-tvs-card{border-radius:16px;}}',
      '.snx-tvs-head{display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;}',
      '.snx-tvs-head h3{margin:0;font-size:17px;color:#e6f5ff;}',
      '.snx-tvs-x{background:none;border:none;color:#5a8aaa;font-size:22px;cursor:pointer;min-width:44px;min-height:44px;}',
      '.snx-tvs-tabs{display:flex;gap:6px;margin-bottom:12px;}',
      '.snx-tvs-tab{flex:1;padding:9px;border-radius:10px;border:1px solid rgba(0,174,239,.3);background:transparent;color:#8fc4e8;font-weight:700;cursor:pointer;}',
      '.snx-tvs-tab.active{background:rgba(0,174,239,.18);color:#e6f5ff;}',
      '.snx-tvs-kinds{display:flex;gap:6px;flex-wrap:wrap;margin:4px 0 4px;}',
      '.snx-tvs-kind{flex:1;min-width:30%;padding:10px 6px;border-radius:10px;border:1px solid rgba(0,174,239,.3);background:transparent;color:#c8e8ff;cursor:pointer;font-weight:700;}',
      '.snx-tvs-kind.active{border-color:#00AEEF;background:rgba(0,174,239,.2);}',
      '.snx-tvs-label{display:block;font-size:11px;font-weight:700;color:#5a8aaa;letter-spacing:.5px;text-transform:uppercase;margin:12px 0 4px;}',
      '.snx-tvs-card input[type=text],.snx-tvs-card textarea,.snx-tvs-card select{width:100%;box-sizing:border-box;padding:10px;border-radius:10px;border:1px solid rgba(0,174,239,.3);background:#020a14;color:#e6f5ff;font-size:16px;}',
      '.snx-tvs-card textarea{min-height:70px;resize:vertical;}',
      '.snx-tvs-hint{font-size:12px;color:#5a8aaa;margin-top:4px;}',
      '.snx-tvs-check{display:flex;gap:10px;align-items:flex-start;margin-top:12px;font-size:13px;color:#9bbdd8;line-height:1.4;}',
      '.snx-tvs-check input{width:20px;height:20px;flex:0 0 auto;margin-top:1px;}',
      '.snx-tvs-btn{width:100%;margin-top:14px;padding:12px;border-radius:12px;border:none;background:linear-gradient(90deg,#0077b6,#00AEEF);color:#fff;font-weight:800;font-size:15px;cursor:pointer;}',
      '.snx-tvs-btn:disabled{opacity:.5;cursor:default;}',
      '.snx-tvs-prog{height:6px;border-radius:3px;background:rgba(0,174,239,.15);margin-top:10px;overflow:hidden;display:none;}',
      '.snx-tvs-prog > div{height:100%;width:0;background:#00AEEF;transition:width .2s;}',
      '#snxTvSubStatus{min-height:20px;margin-top:8px;font-size:13px;}',
      '.snx-tvs-item{border:1px solid rgba(0,174,239,.2);border-radius:12px;padding:10px 12px;margin-bottom:8px;}',
      '.snx-tvs-item-title{font-weight:700;color:#e6f5ff;word-break:break-word;}',
      '.snx-tvs-item-meta{font-size:12px;color:#5a8aaa;margin-top:2px;}',
      '.snx-tvs-item-note{font-size:12px;color:#ffb3b3;margin-top:4px;}',
      '.snx-tvs-withdraw{margin-top:6px;background:none;border:1px solid rgba(255,107,107,.5);color:#ff8080;border-radius:8px;padding:6px 10px;cursor:pointer;font-size:12px;}',
    ].join('');
    document.head.appendChild(style);

    const kindBtns = Object.keys(KINDS).map(k =>
      '<button type="button" class="snx-tvs-kind" data-kind="' + k + '">' + KINDS[k].label + '</button>').join('');

    const sheet = document.createElement('div');
    sheet.id = 'snxTvSubSheet';
    sheet.setAttribute('role', 'dialog');
    sheet.setAttribute('aria-modal', 'true');
    sheet.setAttribute('aria-label', 'Submit to Shadow Nexus TV');
    sheet.innerHTML =
      '<div class="snx-tvs-card">' +
        '<div class="snx-tvs-head"><h3>📤 Submit to Shadow Nexus TV</h3>' +
          '<button class="snx-tvs-x" aria-label="Close" onclick="window.SNXTvSubmit.close()">✕</button></div>' +
        '<div class="snx-tvs-tabs">' +
          '<button class="snx-tvs-tab active" data-tab="new">New submission</button>' +
          '<button class="snx-tvs-tab" data-tab="mine">My submissions</button>' +
        '</div>' +
        '<div id="snxTvSubNew">' +
          '<div class="snx-tvs-hint" style="margin-top:0;">The Founder reviews every submission. Only approved content goes on air, credited to your username. Up to ' + DAILY_LIMIT + ' submissions a day.</div>' +
          '<span class="snx-tvs-label">What are you sending?</span>' +
          '<div class="snx-tvs-kinds">' + kindBtns + '</div>' +
          '<div class="snx-tvs-hint" id="snxTvSubKindHint"></div>' +
          '<span class="snx-tvs-label">File</span>' +
          '<input type="file" id="snxTvSubFile">' +
          '<div class="snx-tvs-hint" id="snxTvSubFileInfo"></div>' +
          '<span class="snx-tvs-label">Title</span>' +
          '<input type="text" id="snxTvSubTitle" maxlength="120" placeholder="Give it a title">' +
          '<span class="snx-tvs-label">Description (optional)</span>' +
          '<textarea id="snxTvSubDesc" maxlength="500" placeholder="What is it about?"></textarea>' +
          '<span class="snx-tvs-label">Channel</span>' +
          '<select id="snxTvSubChannel"></select>' +
          '<label class="snx-tvs-check"><input type="checkbox" id="snxTvSubOwn">' +
            '<span>I made this or have the rights to share it, and it does not contain anyone else\'s music, video or likeness without permission.</span></label>' +
          '<label class="snx-tvs-check"><input type="checkbox" id="snxTvSubRules">' +
            '<span>It follows the Shadow Nexus community rules (no hate, harassment, nudity, violence or illegal content).</span></label>' +
          '<div class="snx-tvs-prog" id="snxTvSubProg"><div id="snxTvSubProgBar"></div></div>' +
          '<div id="snxTvSubStatus"></div>' +
          '<button class="snx-tvs-btn" id="snxTvSubBtn" onclick="window.SNXTvSubmit._submit()">Send for review</button>' +
        '</div>' +
        '<div id="snxTvSubMine" style="display:none;"><div id="snxTvSubMineList">Loading…</div></div>' +
      '</div>';
    document.body.appendChild(sheet);

    sheet.addEventListener('click', e => { if (e.target === sheet && !_busy) _close(); });
    sheet.querySelectorAll('.snx-tvs-kind').forEach(b => b.addEventListener('click', () => _setKind(b.dataset.kind)));
    sheet.querySelectorAll('.snx-tvs-tab').forEach(b => b.addEventListener('click', () => _setTab(b.dataset.tab)));
    _el('snxTvSubFile').addEventListener('change', _onFileChosen);
    _setKind(_kind);
  }

  function _setTab(tab) {
    document.querySelectorAll('#snxTvSubSheet .snx-tvs-tab').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
    _el('snxTvSubNew').style.display  = tab === 'new'  ? '' : 'none';
    _el('snxTvSubMine').style.display = tab === 'mine' ? '' : 'none';
    if (tab === 'mine') _subscribeMine();
  }

  function _setKind(kind) {
    if (_busy || !KINDS[kind]) return;
    _kind = kind;
    const k = KINDS[kind];
    document.querySelectorAll('#snxTvSubSheet .snx-tvs-kind').forEach(b => b.classList.toggle('active', b.dataset.kind === kind));
    _el('snxTvSubKindHint').textContent = k.hint;
    const f = _el('snxTvSubFile');
    f.accept = k.accept;
    f.value = '';
    _el('snxTvSubFileInfo').textContent = '';
    const sel = _el('snxTvSubChannel');
    sel.innerHTML = k.channels.map(id => '<option value="' + id + '">' + _esc(CHANNELS[id]) + '</option>').join('');
    sel.value = k.defaultChannel;
    sel.disabled = k.channels.length === 1;
    _status('');
  }

  function _onFileChosen() {
    const f = _el('snxTvSubFile').files[0];
    const info = _el('snxTvSubFileInfo');
    if (!f) { info.textContent = ''; return; }
    info.textContent = f.name + ' · ' + _fmtBytes(f.size);
    // Fill the title from the file name unless the member typed their own
    const t = _el('snxTvSubTitle');
    if (t && (!t.value.trim() || t.dataset.auto === t.value)) {
      t.value = f.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim().slice(0, 120);
      t.dataset.auto = t.value;
    }
  }

  /* ── validation + submit ─────────────────────────────────── */

  async function _validate(file) {
    const k = KINDS[_kind];
    if (!file) return { err: 'Choose a file first.' };
    const type = (file.type || '').toLowerCase();
    const typeOk = k.mediaKind === 'audio' ? type.startsWith('audio/') : type.startsWith('video/');
    if (!typeOk) {
      return { err: k.mediaKind === 'audio' ? 'That is not an audio file. Choose a song (MP3, M4A, WAV…).' : 'That is not a video file. Choose a video (MP4, MOV, WebM…).' };
    }
    if (file.size <= 0) return { err: 'That file is empty.' };
    if (file.size > k.maxBytes) return { err: 'File is too large (' + _fmtBytes(file.size) + '). Max is ' + _fmtBytes(k.maxBytes) + '.' };
    const dur = await _probeDuration(file, k.mediaKind);
    if (dur && dur > k.maxSec) return { err: 'Too long (' + _fmtTime(dur) + '). Max is ' + _fmtTime(k.maxSec) + '.' };
    return { duration: dur || null };
  }

  function _isFounder() { return global._snxRole === 'founder'; }
  function _nowMs() {
    const tv = global.SNXTv;
    return (tv && typeof tv._serverNow === 'function') ? tv._serverNow() : Date.now();
  }

  /** { day, used } for today (UTC day number, as the rules compute it). */
  async function _quotaToday(uid) {
    const day = Math.floor(_nowMs() / DAY_MS);
    try {
      const { doc, getDoc } = _fs();
      const snap = await getDoc(doc(_db(), COL_QUOTA, uid));
      const d = snap.exists() ? snap.data() : null;
      return { day, used: d && Number(d.day) === day ? (Number(d.count) || 0) : 0 };
    } catch (e) {
      // Rules not deployed yet (collection unknown) — let the write decide
      return { day, used: 0 };
    }
  }

  /** Best-effort delete of one of the member's own uploaded files. */
  async function _deleteOwnFile(key) {
    const user = _user();
    if (!user || !key || key.indexOf('submissions/' + user.uid + '/') !== 0) return;
    try {
      const idToken = await user.getIdToken();
      await fetch(WORKER + '/r2/delete', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken, r2Key: key, ownerId: user.uid }),
      });
    } catch (e) { console.warn(LOG, 'file cleanup failed', e && e.message); }
  }

  async function _submit() {
    if (_busy) return;
    const user = _user();
    if (!user || user.isAnonymous) { _status('Sign in to your Shadow Nexus account to submit.', 'err'); return; }

    const k     = KINDS[_kind];
    const file  = _el('snxTvSubFile').files[0];
    const title = _el('snxTvSubTitle').value.trim().slice(0, 120);
    const desc  = _el('snxTvSubDesc').value.trim().slice(0, 500);
    const ch    = _el('snxTvSubChannel').value;

    if (!title) { _status('Add a title.', 'err'); return; }
    if (!k.channels.includes(ch)) { _status('Choose a channel.', 'err'); return; }
    if (!_el('snxTvSubOwn').checked)   { _status('Please confirm you have the rights to share this.', 'err'); return; }
    if (!_el('snxTvSubRules').checked) { _status('Please confirm it follows the community rules.', 'err'); return; }

    if ((global._snxUserData || {}).suspended === true) { _status('Your account is suspended, so you cannot submit right now.', 'err'); return; }

    _busy = true;
    const btn = _el('snxTvSubBtn');
    btn.disabled = true;
    _status('Checking your file…');
    const founder = _isFounder();
    const quota = founder ? null : await _quotaToday(user.uid);
    if (quota && quota.used >= DAILY_LIMIT) {
      _status('You have sent ' + DAILY_LIMIT + ' submissions today — the daily limit. Please try again tomorrow.', 'err');
      _busy = false; btn.disabled = false; return;
    }
    const v = await _validate(file);
    if (v.err) { _status(v.err, 'err'); _busy = false; btn.disabled = false; return; }

    const prog = _el('snxTvSubProg'), bar = _el('snxTvSubProgBar');
    prog.style.display = 'block';
    bar.style.width = '0%';
    _status('Uploading… keep this screen open.');

    let uploadedKey = '';
    try {
      const ext = ((file.name.split('.').pop() || '').toLowerCase().replace(/[^a-z0-9]/g, '') || (k.mediaKind === 'audio' ? 'mp3' : 'mp4')).slice(0, 8);
      const key = 'submissions/' + user.uid + '/tv_' + _rid() + '.' + ext;
      const up = await _chunkedUpload(file, key, pct => { bar.style.width = pct + '%'; });
      uploadedKey = up.key || key;

      const ud = global._snxUserData || {};
      const { collection, addDoc, serverTimestamp, doc, writeBatch } = _fs();
      const data = {
        submitterUid:      user.uid,
        submitterName:     String(ud.displayName || user.displayName || '').slice(0, 80),
        submitterUsername: String(ud.username || '').slice(0, 40),
        submitterAvatar:   String(ud.avatar || '').slice(0, 500),
        kind:              _kind,
        mediaKind:         k.mediaKind,
        title,
        description:       desc,
        requestedChannel:  ch,
        url:               up.url,
        key:               up.key,
        mimeType:          String(file.type || '').slice(0, 100),
        fileSize:          file.size,
        ownershipConfirmed: true,
        rulesAccepted:     true,
        status:            'pending',
        createdAt:         serverTimestamp(),
      };
      if (v.duration) data.duration = v.duration;
      if (quota && writeBatch) {
        // Submission + today's counter in one write (the rules check both)
        const batch = writeBatch(_db());
        batch.set(doc(_db(), COL_QUOTA, user.uid), { day: quota.day, count: quota.used + 1 });
        batch.set(doc(collection(_db(), COL_SUBS)), data);
        try {
          await batch.commit();
        } catch (e) {
          // Older rules (before the daily limit) do not know the counter
          // document; a plain write is still checked by those rules.
          if (!/permission|insufficient/i.test(String((e && (e.code || e.message)) || ''))) throw e;
          try { await addDoc(collection(_db(), COL_SUBS), data); }
          catch (_) { throw e; }
        }
      } else {
        await addDoc(collection(_db(), COL_SUBS), data);
      }
      uploadedKey = '';

      _status('✓ Sent! The Founder will review it. You can follow it under "My submissions".', 'ok');
      _el('snxTvSubFile').value = '';
      _el('snxTvSubTitle').value = '';
      _el('snxTvSubDesc').value = '';
      _el('snxTvSubFileInfo').textContent = '';
      _el('snxTvSubOwn').checked = false;
      _el('snxTvSubRules').checked = false;
      setTimeout(() => { prog.style.display = 'none'; }, 1200);
    } catch (e) {
      console.warn(LOG, 'submit failed', e);
      if (uploadedKey) _deleteOwnFile(uploadedKey);   // don't leave an orphan file
      _status('Could not send: ' + (e && e.message ? String(e.message).replace(/\.+$/, '') : 'unknown error') + '. Please try again.', 'err');
      prog.style.display = 'none';
    } finally {
      _busy = false;
      btn.disabled = false;
    }
  }

  /* ── My submissions ──────────────────────────────────────── */

  function _subscribeMine() {
    const user = _user();
    const list = _el('snxTvSubMineList');
    if (!user) { list.textContent = 'Sign in to see your submissions.'; return; }
    if (_mineUnsub) return;
    const { collection, query, where, onSnapshot } = _fs();
    // Single-field filter only (no composite index needed); sorted client-side.
    const q = query(collection(_db(), COL_SUBS), where('submitterUid', '==', user.uid));
    _mineUnsub = onSnapshot(q, snap => {
      const rows = [];
      snap.forEach(d => rows.push({ id: d.id, ...d.data() }));
      const ms = v => (v && typeof v.toMillis === 'function') ? v.toMillis() : (Number(v) || 0);
      rows.sort((a, b) => ms(b.createdAt) - ms(a.createdAt));
      _mineKeys = {};
      rows.forEach(r => { if (r.key) _mineKeys[r.id] = r.key; });
      _renderMine(rows);
    }, err => {
      console.warn(LOG, 'my submissions error', err);
      list.textContent = 'Could not load your submissions.';
    });
  }

  function _renderMine(rows) {
    const list = _el('snxTvSubMineList');
    if (!list) return;
    if (!rows.length) { list.innerHTML = '<div class="snx-tvs-hint">You have not submitted anything yet.</div>'; return; }
    list.innerHTML = rows.map(r => {
      const st = STATUS_LABEL[r.status] || { text: r.status || '—', color: '#8fc4e8' };
      const kind = KINDS[r.kind] ? KINDS[r.kind].label : r.kind;
      return '<div class="snx-tvs-item">' +
        '<div class="snx-tvs-item-title">' + _esc(r.title || 'Untitled') + '</div>' +
        '<div class="snx-tvs-item-meta">' + _esc(kind) + ' · ' + _esc(CHANNELS[r.requestedChannel] || r.requestedChannel || '') +
          (r.duration ? ' · ' + _fmtTime(r.duration) : '') + '</div>' +
        '<div class="snx-tvs-item-meta" style="color:' + st.color + ';font-weight:700;">' + st.text + '</div>' +
        (r.reviewNote ? '<div class="snx-tvs-item-note">Note from the Founder: ' + _esc(r.reviewNote) + '</div>' : '') +
        (r.removedNote ? '<div class="snx-tvs-item-note">Taken off air: ' + _esc(r.removedNote) + '</div>' : '') +
        (r.status === 'pending'
          ? '<button class="snx-tvs-withdraw" onclick="window.SNXTvSubmit._withdraw(' + JSON.stringify(r.id).replace(/"/g, '&quot;') + ', this)">Withdraw</button>'
          : '') +
      '</div>';
    }).join('');
  }

  /* Two-tap withdraw inside the sheet (a separate confirm dialog would open
     underneath this sheet on some screens). */
  const _armed = {};
  async function _withdraw(id, btn) {
    if (!_armed[id]) {
      _armed[id] = true;
      if (btn) { btn.textContent = 'Tap again to withdraw'; btn.style.background = 'rgba(255,107,107,.15)'; }
      setTimeout(() => {
        delete _armed[id];
        if (btn && btn.isConnected) { btn.textContent = 'Withdraw'; btn.style.background = ''; }
      }, 4000);
      return;
    }
    delete _armed[id];
    if (btn) { btn.disabled = true; btn.textContent = 'Withdrawing…'; }
    try {
      const key = _mineKeys[id];
      const { doc, deleteDoc } = _fs();
      await deleteDoc(doc(_db(), COL_SUBS, id));
      if (key) _deleteOwnFile(key);
    } catch (e) {
      if (btn) { btn.disabled = false; btn.textContent = 'Withdraw'; }
      alert('Could not withdraw: ' + (e && e.message));
    }
  }

  /* ── open / close ────────────────────────────────────────── */

  function _open() {
    const user = _user();
    if (!user || user.isAnonymous) {
      if (typeof global.toastNotification === 'function') global.toastNotification('Sign in to submit to Shadow Nexus TV.');
      return;
    }
    _ensureDom();
    _el('snxTvSubSheet').classList.add('open');
    _setTab('new');
  }

  function _close() {
    if (_busy) { _status('Upload in progress — please wait until it finishes.', 'err'); return; }
    const s = _el('snxTvSubSheet');
    if (s) s.classList.remove('open');
    if (_mineUnsub) { _mineUnsub(); _mineUnsub = null; }
  }

  global.SNXTvSubmit = {
    open: _open,
    close: _close,
    _submit,
    _withdraw,
    get version() { return VERSION; },
  };

  console.log(LOG, 'module loaded', VERSION);

})(window);
