/*
 * CourtQ host app: runs the session. Repeat review, tap scoring, the announcer, timers,
 * match history, past sessions, scorer links, and live publishing for phones and the TV.
 */
(function () {
  'use strict';

  var C = window.CourtQCore;
  var CI = window.CourtQCheckin;
  var KEY = 'courtq.v1';
  var SOUND_KEY = 'courtq.sound';
  var GAME_TO_KEY = 'courtq.gameTo';
  var ARCHIVE_KEY = 'courtq.archive';
  var MAX_UNDO = 30;
  var POLL_MS = 3000;
  var PUBLISH_DELAY_MS = 800;
  var RETRY_REMOTE_MS = 15000;
  var SECOND_CALL_MS = 120000;
  var ARCHIVE_DAYS = 90;
  var BUILD = 'connection-check-v2';
  var COURT_COLORS = ['#DDE255', '#F35695', '#F98805', '#F8DBDB', '#9BD3B8', '#F6B3C9'];

  var state = null;
  var undoStack = [];
  var toastTimer = null;
  var trayCache = [];
  var scorerReports = [];
  var remote = { ok: null, lastTry: 0 };
  var publishTimer = null;
  var secondCalled = {};       // court index -> setAt already called for the second time
  var swapOpen = null;         // {ci, outId} while choosing a replacement
  var pad = null;              // score pad state
  var isTV = false;

  function $(sel) { return document.querySelector(sel); }
  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function nameOf(id) { return C.nameOf(state, id); }
  function playerOf(id) { return state.players[id]; }
  function soundOn() { return localStorage.getItem(SOUND_KEY) !== '0'; }
  function initials(name) {
    var parts = String(name).trim().split(/\s+/);
    var s = parts[0] ? parts[0].charAt(0) : '';
    if (parts.length > 1) s += parts[parts.length - 1].charAt(0);
    return s.toUpperCase() || '?';
  }
  function levelClass(level) {
    if (level >= 4.5) return 'l5';
    if (level >= 3.5) return 'l4';
    if (level >= 2.5) return 'l3';
    return 'l2';
  }
  function avatar(p) {
    return '<span class="av ' + levelClass(p.level) + '" aria-hidden="true">' + esc(initials(p.name)) + '</span>';
  }
  function levelOptions(selected) {
    var out = '';
    for (var i = 2; i <= 10; i++) {
      var v = i / 2;
      out += '<option value="' + v + '"' + (v === Number(selected) ? ' selected' : '') + '>' + v.toFixed(1) + '</option>';
    }
    return out;
  }
  function fmt(ms) {
    if (!ms || ms < 0) ms = 0;
    var total = Math.floor(ms / 1000);
    var h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
    var pad2 = function (n) { return (n < 10 ? '0' : '') + n; };
    return (h ? h + ':' : '') + pad2(m) + ':' + pad2(s);
  }
  function courtColor(ci) { return COURT_COLORS[ci % COURT_COLORS.length]; }
  function namesHtml(ids) {
    return ids.map(function (id) { return esc(nameOf(id)); }).join(' <span class="sep">&amp;</span> ');
  }
  function namesText(ids) { return ids.map(nameOf).join(' & '); }
  function waitedSummary(ids) {
    var waits = ids.map(function (id) {
      var p = playerOf(id);
      return p && p.lastWaitMin != null ? p.lastWaitMin : 0;
    });
    var avg = waits.reduce(function (a, b) { return a + b; }, 0) / (waits.length || 1);
    var longest = Math.max.apply(null, waits.concat([0]));
    return 'Waited avg ' + Math.round(avg) + ' min · longest ' + Math.round(longest) + ' min';
  }
  function favouriteGameTo() {
    var v = parseInt(localStorage.getItem(GAME_TO_KEY), 10);
    return v > 0 ? v : 11;
  }

  /* ---------- storage, history, publishing ---------- */

  function loadState() {
    try {
      var r = C.parseState(localStorage.getItem(KEY) || 'null');
      if (r.state) {
        if (!r.state.code) r.state.code = C.makeCode();
        r.state.courts.forEach(function (c) { if (c.scorer === undefined) c.scorer = null; });
        return r.state;
      }
    } catch (e) { /* start a new session */ }
    return C.newState({});
  }

  function save() {
    try { localStorage.setItem(KEY, JSON.stringify(state)); }
    catch (e) { toast('This device could not save the session. Export a backup now.'); }
    schedulePublish();
  }

  function tokenKey() { return 'courtq.token.' + state.code; }
  function randomToken() {
    var bytes = new Uint8Array(24);
    (window.crypto || window.msCrypto).getRandomValues(bytes);
    return Array.prototype.map.call(bytes, function (b) { return (b % 36).toString(36); }).join('');
  }
  function hostToken() {
    var t = localStorage.getItem(tokenKey());
    if (!t) { t = randomToken(); localStorage.setItem(tokenKey(), t); }
    return t;
  }

  function setSync(ok, text) {
    remote.ok = ok;
    var pill = $('#sync-pill');
    pill.textContent = text;
    pill.classList.toggle('on', !!ok);
    pill.classList.toggle('warn', ok === false && text.indexOf('Sync error') === 0);
  }

  function schedulePublish() {
    clearTimeout(publishTimer);
    publishTimer = setTimeout(publish, PUBLISH_DELAY_MS);
  }

  function scorerList() {
    return state.courts.map(function (c, i) { return c.scorer ? { n: i + 1, token: c.scorer } : null; })
      .filter(Boolean);
  }

  function publish() {
    if (!state || !CI.validCode(state.code)) return;
    if (remote.ok === false && Date.now() - remote.lastTry < RETRY_REMOTE_MS) return;
    remote.lastTry = Date.now();
    var snapshot = C.publicSnapshot(state);
    CI.RemoteTransport.publish(state.code, hostToken(), snapshot, scorerList()).then(function () {
      setSync(true, 'Live · phones can join');
    }).catch(function (err) {
      // No HTTP status means the request never got a reply (network down or site not on Netlify).
      if (!err.status || err.status === 404) {
        setSync(false, 'Local only · phones need the live site');
      } else {
        setSync(false, 'Sync error: ' + err.message);
      }
    });
  }

  // Apply a change, or show the error and leave the session untouched.
  function commit(mutate) {
    var before = JSON.stringify(state);
    var result = mutate(state) || { ok: true };
    if (result.error) {
      state = JSON.parse(before);
      toast(result.error);
      return result;
    }
    undoStack.push(before);
    if (undoStack.length > MAX_UNDO) undoStack.shift();
    save();
    render();
    return result;
  }

  // Run a change and, if asked, fill open courts. Announce any courts that got a lineup.
  function run(fn, fill) {
    var r = commit(function (s) {
      var out = fn(s) || { ok: true };
      if (out.error) return out;
      var lined = (out.lined || []).slice();
      if (fill) lined = lined.concat(C.fillCourts(s));
      out.lined = lined;
      return out;
    });
    if (r && r.lined && r.lined.length) announceCourts(r.lined);
    return r;
  }

  function undo() {
    if (!undoStack.length) return;
    state = JSON.parse(undoStack.pop());
    save();
    render();
    toast('Undone');
  }

  /* ---------- feedback and announcer ---------- */

  function toast(text) {
    var el = $('#toast');
    el.textContent = text;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove('show'); }, 3200);
  }

  function chime() {
    try {
      var Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      var ctx = new Ctx();
      var osc = ctx.createOscillator();
      var gain = ctx.createGain();
      osc.frequency.value = 880;
      osc.connect(gain);
      gain.connect(ctx.destination);
      gain.gain.setValueAtTime(0.18, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.6);
      osc.start();
      osc.stop(ctx.currentTime + 0.6);
    } catch (e) { /* audio is optional */ }
  }

  function speak(text) {
    if (!('speechSynthesis' in window)) return;
    try { window.speechSynthesis.speak(new SpeechSynthesisUtterance(text)); }
    catch (e) { /* voice is optional */ }
  }

  // The call: names of the four players and the court they go to.
  function callCourt(ci) {
    var m = state.courts[ci] && state.courts[ci].match;
    if (!m) return;
    var all = m.a.concat(m.b).map(nameOf);
    var list = all.length > 1 ? all.slice(0, -1).join(', ') + ' and ' + all[all.length - 1] : all.join('');
    speak('Court ' + (ci + 1) + ': ' + list + ', please proceed to Court ' + (ci + 1) + '.');
  }

  function announceCourts(list) {
    if (!list.length || !soundOn()) return;
    chime();
    list.forEach(function (ci) { callCourt(ci); });
  }

  // A second call if a lineup hasn't started two minutes after it was set.
  function checkSecondCalls() {
    if (!soundOn()) return;
    state.courts.forEach(function (c, ci) {
      var m = c.match;
      if (!m || m.startedAt) return;
      if (Date.now() - m.setAt < SECOND_CALL_MS) return;
      if (secondCalled[ci] === m.setAt) return;
      secondCalled[ci] = m.setAt;
      speak('Court ' + (ci + 1) + ', start match now.');
    });
  }

  /* ---------- rendering: controls, board, alerts ---------- */

  function setIfIdle(sel, value) {
    var el = $(sel);
    if (document.activeElement !== el) el.value = value;
  }

  function renderControls() {
    var n = state.courts.length, opts = '';
    for (var i = 1; i <= C.MAX_COURTS; i++) {
      opts += '<option value="' + i + '"' + (i === n ? ' selected' : '') + '>' + i + '</option>';
    }
    $('#court-count').innerHTML = opts;
    $('#mode').value = state.mode;
    $('#auto').checked = state.auto;
    $('#sound').checked = soundOn();
    setIfIdle('#session-name', state.name);
    setIfIdle('#sponsor', state.sponsor || '');
    $('#undo').disabled = undoStack.length === 0;
  }

  function renderBoard() {
    var st = C.publicSnapshot(state).stats;
    var freeCourts = state.courts.map(function (c, ci) { return c.match ? -1 : ci; }).filter(function (ci) { return ci >= 0; });
    var ready = C.eligible(state).length >= 4;
    $('#st-court').textContent = st.inPlay + '/' + st.courts;
    $('#st-longest').textContent = Math.round(st.longestWait);
    $('#st-waiting').textContent = st.waiting;
    $('#st-games').textContent = st.games;
    $('#board-sub').textContent = st.courts + ' courts · ' + st.inPlay + ' in play · ' + st.waiting + ' waiting';
    $('#clock').setAttribute('data-since', state.clockStart || '');
    var needs = $('#needs');
    if (freeCourts.length && ready) {
      needs.hidden = false;
      $('#needs-text').textContent = 'Court ' + (freeCourts[0] + 1) + ' is free and four players are ready.';
    } else if (freeCourts.length && !state.auto) {
      needs.hidden = false;
      $('#needs-text').textContent = 'Court ' + (freeCourts[0] + 1) + ' is free. Waiting for four players.';
    } else {
      needs.hidden = true;
    }
  }

  // Repeat alerts and scorer reports, above the courts.
  function renderAlerts() {
    var rows = [];
    state.courts.forEach(function (c, ci) {
      var m = c.match;
      if (!m || m.startedAt || m.kept) return;
      var flags = C.lineupRepeats(state, m.a, m.b);
      if (!flags.length) return;
      var f = flags[0];
      rows.push('<div class="alert repeat-alert" role="status">' +
        '<span class="alert-tag">Repeat</span>' +
        '<span class="alert-text">Court ' + (ci + 1) + ': ' + esc(f.names.join(' & ')) + ' would ' +
        (f.kind === 'partner' ? 'be partners' : 'play each other') + ' for the ' + ordinal(f.times) + ' time.</span>' +
        '<button class="btn primary small" type="button" data-action="review" data-court="' + ci + '">Review</button></div>');
    });
    scorerReports.forEach(function (r) {
      var ci = r.court - 1;
      var m = state.courts[ci] && state.courts[ci].match;
      rows.push('<div class="alert report-alert" role="status">' +
        '<span class="alert-tag">Scorer</span>' +
        '<span class="alert-text">Court ' + r.court + ': scorer reports ' + (r.sa > r.sb ? 'Team A' : 'Team B') + ' wins ' +
        Math.max(r.sa, r.sb) + '–' + Math.min(r.sa, r.sb) + (m ? '' : ' (court already finished)') + '.</span>' +
        '<button class="btn primary small" type="button" data-action="accept-report" data-id="' + esc(r.id) + '"' + (m && m.startedAt ? '' : ' disabled') + '>Accept</button>' +
        '<button class="btn glass small" type="button" data-action="dismiss-report" data-id="' + esc(r.id) + '">Dismiss</button></div>');
    });
    var el = $('#alerts');
    el.innerHTML = rows.join('');
    el.hidden = rows.length === 0;
  }

  function ordinal(n) {
    var s = ['th', 'st', 'nd', 'rd'], v = n % 100;
    return n + (s[(v - 20) % 10] || s[v] || s[0]);
  }

  /* ---------- rendering: courts ---------- */

  // The review strip: the warning, the reason, and the one-tap fixes.
  function reviewStrip(ci, m) {
    var flags = C.lineupRepeats(state, m.a, m.b);
    var opts = C.repeatOptions(state, ci) || { canRepair: false, waiting: [] };
    var head = flags.map(function (f) {
      return esc(f.names.join(' & ')) + ' ' + (f.kind === 'partner' ? 'as teammates' : 'across the net') + ' for the ' + ordinal(f.times) + ' time';
    }).join('; ');
    var why = flags.map(function (f) {
      return esc(f.names.join(' and ')) + ' have ' + (f.kind === 'partner' ? 'been partners' : 'played against each other') +
        ' ' + (f.times - 1) + ' time' + (f.times - 1 === 1 ? '' : 's') + '. This game would be the ' + ordinal(f.times) + '.';
    }).join(' ');
    var names = m.a.concat(m.b).map(function (id) {
      var open = swapOpen && swapOpen.ci === ci && swapOpen.outId === id;
      return '<button class="chip" type="button" data-action="swap-open" data-court="' + ci + '" data-id="' + id + '" aria-expanded="' + open + '">' + esc(nameOf(id)) + '</button>';
    }).join('');
    var chooser = '';
    if (swapOpen && swapOpen.ci === ci) {
      var options = opts.waiting.slice(0, 8).map(function (w) {
        return '<button class="btn glass small" type="button" data-action="swap" data-court="' + ci + '" data-out="' + swapOpen.outId + '" data-in="' + w.id + '">' + esc(w.name) + '</button>';
      }).join('');
      chooser = '<div class="swap-list"><span class="small muted">Swap ' + esc(nameOf(swapOpen.outId)) + ' for:</span> ' +
        (options || '<span class="small muted">No one else is waiting.</span>') + '</div>';
    }
    return '<div class="repeat-strip" role="group" aria-label="Repeat detected">' +
      '<div class="strip-head"><strong>Repeat detected</strong> <span class="strip-names">' + head + '</span></div>' +
      '<details class="why"><summary>Why?</summary><p class="small">' + why + ' Tap a name below to swap that player, or mix the four.</p></details>' +
      '<div class="chips">' + names + '</div>' + chooser +
      '<div class="strip-actions">' +
        (opts.canRepair ? '<button class="btn primary small" type="button" data-action="repair" data-court="' + ci + '">Re-pair teams</button>' : '') +
        '<button class="btn glass small" type="button" data-action="change" data-court="' + ci + '">Change players</button>' +
        '<button class="btn primary small" type="button" data-action="keep" data-court="' + ci + '">Keep it</button>' +
      '</div></div>';
  }

  function courtHtml(c, ci) {
    var n = ci + 1, m = c.match, color = courtColor(ci);
    var head = '<header><h3>Court ' + n + '</h3>';
    if (!m) {
      var ready = C.eligible(state).length >= 4;
      var action = ready
        ? '<button class="btn primary small" type="button" data-action="start" data-court="' + ci + '">Start game</button>'
        : '<p class="small muted">Waiting for four players</p>';
      return '<article class="court empty" style="--cc:' + color + '" aria-label="Court ' + n + ', open">' +
        head + '<span class="pill quiet">Open</span></header>' + action + '</article>';
    }
    var review = !m.startedAt && !m.kept && C.lineupRepeats(state, m.a, m.b).length > 0;
    var teams = '<div class="teams">' +
      '<div class="team-line"><span class="tag">A</span><span class="team-names">' + namesHtml(m.a) + '</span></div>' +
      '<div class="vs">vs</div>' +
      '<div class="team-line"><span class="tag">B</span><span class="team-names">' + namesHtml(m.b) + '</span></div></div>';
    if (!m.startedAt) {
      // Lineup set, game not started yet.
      return '<article class="court lined' + (review ? ' review' : '') + '" style="--cc:' + color + '" aria-label="Court ' + n + ', lineup set">' +
        head + '<span class="pill ' + (review ? 'warn' : 'quiet') + '">' + (review ? 'Review' : 'Ready') + '</span></header>' +
        teams +
        (review ? reviewStrip(ci, m) : '') +
        '<div class="actions">' +
          (review ? '' : '<button class="btn primary" type="button" data-action="begin" data-court="' + ci + '">Start match</button>') +
          '<button class="btn glass small" type="button" data-action="call" data-court="' + ci + '" aria-label="Call court ' + n + ' again">Call again</button>' +
          '<button class="btn glass small" type="button" data-action="cancel" data-court="' + ci + '">Cancel</button>' +
        '</div></article>';
    }
    // In play: tap the winner, then the score.
    return '<article class="court live" style="--cc:' + color + '" aria-label="Court ' + n + ', in play">' +
      head + '<span class="game-timer"><span class="muted small">Game</span> <strong data-since="' + m.startedAt + '" data-kind="game">' + fmt(Date.now() - m.startedAt) + '</strong></span></header>' +
      teams +
      '<p class="small muted waited">' + waitedSummary(m.a.concat(m.b)) + '</p>' +
      '<div class="win-row">' +
        '<button class="btn primary" type="button" data-action="win" data-court="' + ci + '" data-side="a">Team A won</button>' +
        '<button class="btn primary" type="button" data-action="win" data-court="' + ci + '" data-side="b">Team B won</button>' +
      '</div>' +
      '<div class="actions"><button class="btn glass small" type="button" data-action="cancel" data-court="' + ci + '">Cancel game</button></div>' +
      '<p class="why">Why these four: ' + esc(m.why.join(', ')) + '</p>' +
      '</article>';
  }

  function renderCourts() {
    $('#courts-list').innerHTML = state.courts.map(courtHtml).join('');
  }

  /* ---------- rendering: queue, preview, standings, games ---------- */

  function renderPreview() {
    var groups = C.previewGroups(state);
    var el = $('#preview');
    if (!groups.length) { el.hidden = true; el.innerHTML = ''; return; }
    el.hidden = false;
    el.innerHTML = '<span class="preview-label">Next up</span>' + groups.map(function (g) {
      return '<div class="preview-group"><strong>Queue ' + g.n + '</strong> <span>' + g.names.map(esc).join(', ') + '</span></div>';
    }).join('');
  }

  function renderQueue() {
    var list = state.queue.filter(function (id) { return playerOf(id); });
    var snap = C.publicSnapshot(state);
    var byId = {};
    snap.queue.forEach(function (q) { byId[q.id] = q; });
    var el = $('#queue-list');
    if (!list.length) {
      el.innerHTML = '<li class="empty-note">No one waiting yet. Add players above, or check players in with the QR code.</li>';
      return;
    }
    el.innerHTML = list.map(function (id, pos) {
      var p = playerOf(id);
      var q = byId[id] || {};
      var isUp = !p.sittingOut && q.upNext;
      var pill = isUp ? '<span class="pill up">Up next</span>' : (p.sittingOut ? '<span class="pill quiet">Sitting out</span>' : '');
      var wait = '';
      if (!p.sittingOut) {
        wait = '<div class="eta' + (q.long ? ' long' : '') + '"><strong data-since="' + Math.round(Date.now() - (q.waitMin || 0) * 60000) + '" data-kind="wait">' +
          fmt((q.waitMin || 0) * 60000) + '</strong><span>' + (q.long ? '20+ min · ' : '') + 'waiting' + (q.eta > 0 ? ' · est. ' + q.eta + ' min' : '') + '</span></div>';
      }
      var safe = esc(p.name);
      return '<li class="qrow' + (isUp ? ' up' : '') + (q.long ? ' long' : '') + '">' +
        '<span class="pos">' + (pos + 1) + '</span>' + avatar(p) +
        '<div class="qname"><strong class="pname">' + safe + '</strong>' + pill +
          '<div class="meta">Level ' + p.level.toFixed(1) + ' · Played ' + p.played + ' · ' + p.wins + 'W ' + p.losses + 'L</div></div>' +
        wait +
        '<div class="qactions">' +
          '<select data-change="level" data-id="' + id + '" aria-label="Level for ' + safe + '">' + levelOptions(p.level) + '</select>' +
          '<button class="btn glass small" type="button" data-action="sit" data-id="' + id + '" aria-pressed="' + p.sittingOut + '">' +
            (p.sittingOut ? 'Back in' : 'Sit out') + '</button>' +
          '<button class="btn danger small" type="button" data-action="remove" data-id="' + id + '">Remove</button>' +
        '</div></li>';
    }).join('');
  }

  function renderStandings() {
    var rows = C.publicSnapshot(state).standings;
    if (!rows.length) { $('#standings-body').innerHTML = '<p class="muted">Rankings appear after the first game.</p>'; return; }
    $('#standings-body').innerHTML = '<table><thead><tr><th>#</th><th>Player</th><th class="num">Pts</th><th class="num">W-L</th><th class="num">+/-</th></tr></thead><tbody>' +
      rows.map(function (p) {
        var rank = p.rank === 1 ? '<span class="rank-1">1</span>' : p.rank;
        return '<tr><td>' + rank + '</td><td>' + esc(p.name) + '</td>' +
          '<td class="num">' + p.points + '</td>' +
          '<td class="num">' + p.wins + '-' + p.losses + '</td>' +
          '<td class="num">' + (p.diff >= 0 ? '+' : '') + p.diff + '</td></tr>';
      }).join('') + '</tbody></table>';
  }

  function renderLog() {
    var el = $('#log');
    if (!state.log.length) { el.innerHTML = '<li class="muted">No games finished yet.</li>'; return; }
    el.innerHTML = state.log.slice(0, 12).map(function (g) {
      var mins = typeof g.mins === 'number' ? ' · ' + Math.round(g.mins) + ' min' : '';
      return '<li><span class="muted small">Court ' + g.court + mins + '</span><br>' +
        esc(g.a.join(' & ')) + ' <span class="score">' + g.sa + '–' + g.sb + '</span> ' + esc(g.b.join(' & ')) + '</li>';
    }).join('');
  }

  /* ---------- score pad: tap the winner, then the score ---------- */

  function openPad(ci, side) {
    var m = state.courts[ci] && state.courts[ci].match;
    if (!m) return toast('That court is empty');
    pad = { ci: ci, winner: side, winScore: favouriteGameTo(), other: false, otherScore: null };
    renderPad();
    var d = $('#pad');
    if (typeof d.showModal === 'function') d.showModal(); else d.setAttribute('open', '');
  }

  function closePad() {
    pad = null;
    var d = $('#pad');
    if (typeof d.close === 'function') d.close(); else d.removeAttribute('open');
  }

  function renderPad() {
    if (!pad) return;
    var m = state.courts[pad.ci].match;
    if (!m) { closePad(); return; }
    var winIds = pad.winner === 'a' ? m.a : m.b;
    var loseIds = pad.winner === 'a' ? m.b : m.a;
    var otherLabel = pad.other && pad.otherScore != null ? 'Other · ' + pad.otherScore : 'Other';
    var winBtn = function (v, label) {
      return '<button class="pad-btn' + (pad.winScore === v && !pad.other ? ' on' : '') + '" type="button" data-action="pad-win" data-score="' + v + '">' + label + '</button>';
    };
    var winRow = [winBtn(11, '11'), winBtn(15, '15'), winBtn(21, '21'),
      '<button class="pad-btn' + (pad.winScore === 12 && !pad.other ? ' on' : '') + '" type="button" data-action="pad-win" data-score="12">Deuce 12–10</button>',
      '<button class="pad-btn' + (pad.winScore === 13 && !pad.other ? ' on' : '') + '" type="button" data-action="pad-win" data-score="13">Deuce 13–11</button>',
      '<button class="pad-btn' + (pad.other ? ' on' : '') + '" type="button" data-action="pad-other">' + esc(otherLabel) + '</button>'].join('');

    var otherGrid = '';
    if (pad.other && pad.otherScore == null) {
      var nums = '';
      for (var v = 2; v <= 30; v++) nums += '<button class="pad-num" type="button" data-action="pad-win" data-score="' + v + '">' + v + '</button>';
      otherGrid = '<p class="small muted">Points for the winning team</p><div class="pad-grid">' + nums + '</div>';
    }

    var loseGrid = '';
    if (pad.winScore && (!pad.other || pad.otherScore != null)) {
      var lose = '';
      for (var k = 0; k < pad.winScore - 1; k++) {
        lose += '<button class="pad-num" type="button" data-action="pad-save" data-lose="' + k + '">' + k + '</button>';
      }
      loseGrid = '<p class="small muted">Tap the points the other team reached. That saves the game.</p><div class="pad-grid">' + lose + '</div>';
    }

    var hint = state.log.length ? '' : '<p class="pad-hint">First game? Tap the winning score, then the losing team\'s score.</p>';
    $('#pad-body').innerHTML =
      '<div class="pad-winner"><span class="tag big">' + (pad.winner === 'a' ? 'A' : 'B') + '</span>' +
        '<div><strong>' + namesHtml(winIds) + '</strong> won</div>' +
        '<button class="btn glass small" type="button" data-action="pad-switch">Switch winner</button></div>' +
      '<p class="small muted">Against ' + namesHtml(loseIds) + '</p>' +
      '<p class="small muted">Winning team\'s score</p>' +
      '<div class="pad-row">' + winRow + '</div>' + otherGrid + hint +
      loseGrid +
      '<div class="pad-foot"><span class="small muted">Scores counted in the standings the same as any game.</span></div>';
  }

  /* ---------- rendering: TV-independent helpers ---------- */

  function renderTray() {
    var badge = $('#checkin-badge');
    badge.hidden = trayCache.length === 0;
    badge.textContent = trayCache.length;
    var dialog = $('#checkin-dialog');
    if (!(dialog.open || dialog.hasAttribute('open'))) return;
    var tray = $('#tray');
    if (!trayCache.length) {
      tray.innerHTML = '<li class="empty-note">Nobody waiting. Players who scan the code appear here.</li>';
      return;
    }
    tray.innerHTML = trayCache.map(function (r) {
      return '<li>' + avatar({ name: r.name, level: r.level }) +
        '<div class="who"><strong>' + esc(r.name) + '</strong><span class="small muted">Level ' + Number(r.level).toFixed(1) + '</span></div>' +
        '<button class="btn primary small" type="button" data-action="admit" data-id="' + esc(r.id) + '">Admit</button>' +
        '<button class="btn glass small" type="button" data-action="dismiss" data-id="' + esc(r.id) + '">Dismiss</button>' +
        '</li>';
    }).join('');
  }

  function renderScorers() {
    var el = $('#scorer-list');
    if (!el) return;
    el.innerHTML = state.courts.map(function (c, ci) {
      var link = c.scorer ? scorerUrl(ci) : '';
      return '<div class="scorer-row"><strong>Court ' + (ci + 1) + '</strong>' +
        (c.scorer
          ? '<input class="link-box" readonly value="' + esc(link) + '" aria-label="Scorer link for court ' + (ci + 1) + '">' +
            '<button class="btn glass small" type="button" data-action="copy-scorer" data-court="' + ci + '">Copy</button>' +
            '<button class="btn glass small" type="button" data-action="new-scorer" data-court="' + ci + '">New link</button>'
          : '<button class="btn primary small" type="button" data-action="new-scorer" data-court="' + ci + '">Create link</button>') +
        '</div>';
    }).join('');
  }

  function scorerUrl(ci) {
    var c = state.courts[ci];
    return new URL('scorer.html?code=' + state.code + '&court=' + (ci + 1) + '&token=' + c.scorer, location.href).href;
  }

  /* ---------- past sessions and history ---------- */

  function loadArchive() {
    try {
      var list = JSON.parse(localStorage.getItem(ARCHIVE_KEY) || '[]');
      var cutoff = Date.now() - ARCHIVE_DAYS * 86400000;
      return Array.isArray(list) ? list.filter(function (x) { return x.endedAt >= cutoff; }) : [];
    } catch (e) { return []; }
  }

  function saveArchive(list) {
    try { localStorage.setItem(ARCHIVE_KEY, JSON.stringify(list.slice(0, 60))); } catch (e) { /* storage full */ }
  }

  function archiveSession(s) {
    if (!s.log.length) return;
    var list = loadArchive();
    list.unshift({ id: s.code + '-' + Date.now(), name: s.name, code: s.code, endedAt: Date.now(), log: s.log, hostToken: hostToken() });
    saveArchive(list);
  }

  function renderPast() {
    var list = loadArchive();
    var el = $('#past-list');
    if (!list.length) { el.innerHTML = '<li class="empty-note">No past sessions on this device yet.</li>'; return; }
    el.innerHTML = list.map(function (x) {
      var d = new Date(x.endedAt);
      return '<li><div class="who"><strong>' + esc(x.name) + '</strong><span class="small muted">' +
        d.toLocaleDateString() + ' · ' + x.log.length + ' games</span></div>' +
        '<button class="btn glass small" type="button" data-action="past-csv" data-id="' + esc(x.id) + '">Download</button>' +
        '<button class="btn glass small" type="button" data-action="past-copy" data-id="' + esc(x.id) + '">Copy</button></li>';
    }).join('');
  }

  function fileName(name, ext) {
    var clean = String(name || 'session').replace(/[^A-Za-z0-9 _-]+/g, '').trim().replace(/\s+/g, '-') || 'session';
    return 'courtq-' + clean + '-' + new Date().toISOString().slice(0, 10) + '.' + ext;
  }

  function downloadText(text, filename, type) {
    var blob = new Blob([text], { type: type || 'text/plain' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  /* ---------- rendering: host entry point ---------- */

  /* ---------- connection check: shows whether each part of the live setup works ---------- */

  function runConnectionCheck() {
    var code = state.code;
    var dlg = document.getElementById('conn-dialog');
    if (!dlg) {
      dlg = document.createElement('dialog');
      dlg.id = 'conn-dialog';
      dlg.className = 'checkin-dialog';
      dlg.innerHTML = '<div class="dialog-head"><h2>Connection check</h2>' +
        '<button class="btn glass small" type="button" id="conn-close">Close</button></div>' +
        '<div id="conn-results"></div>';
      document.body.appendChild(dlg);
      dlg.querySelector('#conn-close').addEventListener('click', function () {
        if (typeof dlg.close === 'function') dlg.close(); else dlg.removeAttribute('open');
      });
    }
    var box = dlg.querySelector('#conn-results');
    box.innerHTML = '';

    function row(ok, label, detail) {
      var p = document.createElement('p');
      p.style.margin = '10px 0';
      var tag = document.createElement('strong');
      tag.textContent = ok ? 'PASS ' : 'FAIL ';
      tag.style.color = ok ? '#DDE255' : '#F35695';
      p.appendChild(tag);
      p.appendChild(document.createTextNode(label));
      if (detail) {
        var d = document.createElement('div');
        d.style.cssText = 'font-size:14px;opacity:.8;word-break:break-all';
        d.textContent = detail;
        p.appendChild(d);
      }
      box.appendChild(p);
    }

    if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
    row(typeof qrcode === 'function', 'QR code library loaded', typeof qrcode === 'function' ? 'ready' : 'the QR code function is missing on this page');

    var api = CI.API;
    fetch(api + '?code=' + code, { cache: 'no-store' }).then(function (r) {
      return r.text().then(function (t) {
        row(r.status === 200, 'Live session is published (GET)', 'HTTP ' + r.status + ' ' + t.slice(0, 160));
      });
    }).catch(function (e) { row(false, 'Live session is published (GET)', 'Network error: ' + e.message); });

    var token = hostToken();
    fetch(api + '?code=' + code + '&list=1', { cache: 'no-store', headers: { 'x-host-token': token } }).then(function (r) {
      return r.text().then(function (t) {
        var names = '';
        if (r.status === 200) {
          try { names = JSON.parse(t).checkins.map(function (c) { return c.name; }).join(', ') || '(empty)'; } catch (e) { names = '?'; }
        }
        row(r.status === 200, 'Host can read the check-in list', r.status === 200 ? 'Waiting: ' + names : 'HTTP ' + r.status + ' ' + t.slice(0, 160));
      });
    }).catch(function (e) { row(false, 'Host can read the check-in list', 'Network error: ' + e.message); });

    fetch(api, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'checkin', code: code, name: 'Connection Test', level: 3 })
    }).then(function (r) {
      return r.text().then(function (t) {
        row(r.status === 200, 'Check-in reaches the server (POST)',
          r.status === 200 ? 'Sent. A "Connection Test" entry is now in the tray: admit or dismiss it.' : 'HTTP ' + r.status + ' ' + t.slice(0, 160));
      });
    }).catch(function (e) { row(false, 'Check-in reaches the server (POST)', 'Network error: ' + e.message); });
  }

  function render() {
    document.body.classList.toggle('tv', isTV);
    if (isTV) { renderTV(); return; }
    renderControls();
    renderBoard();
    renderAlerts();
    renderCourts();
    renderPreview();
    renderQueue();
    renderStandings();
    renderLog();
    renderTray();
    if (pad) renderPad();
  }

  /* ---------- check-in ---------- */

  function joinUrl() {
    return new URL('player.html?code=' + state.code, location.href).href;
  }

  function renderQR() {
    var box = $('#qr');
    try {
      var qr = qrcode(0, 'M');
      qr.addData(joinUrl());
      qr.make();
      box.innerHTML = qr.createSvgTag(6, 2, 'QR code to check in');
    } catch (e) {
      box.textContent = 'QR code unavailable. Use the link below.';
    }
    $('#join-code').textContent = state.code;
    $('#join-url-line').textContent = joinUrl();
  }

  // Requests come from the live API when it's reachable, otherwise from this browser.
  function refreshTray() {
    if (!state || !CI.validCode(state.code)) return;
    var local = CI.LocalTransport.list(state.code);
    var load = remote.ok !== false
      ? CI.RemoteTransport.list(state.code, hostToken()).catch(function () { return local; })
      : Promise.resolve(local);
    load.then(function (list) { trayCache = list; renderTray(); });
  }

  function refreshReports() {
    if (remote.ok !== true) { scorerReports = []; return; }
    CI.RemoteTransport.results(state.code, hostToken()).then(function (list) {
      scorerReports = list;
      renderAlerts();
    }).catch(function () { /* the scorer list is optional */ });
  }

  function openCheckin() {
    renderQR();
    var dialog = $('#checkin-dialog');
    if (typeof dialog.showModal === 'function') dialog.showModal(); else dialog.setAttribute('open', '');
    refreshTray();
  }

  function closeDialog(id) {
    var d = $(id);
    if (typeof d.close === 'function') d.close(); else d.removeAttribute('open');
  }

  function openDialog(id) {
    var d = $(id);
    if (typeof d.showModal === 'function') d.showModal(); else d.setAttribute('open', '');
  }

  function removeRequest(id) {
    var done = function () { refreshTray(); };
    if (remote.ok !== false) {
      CI.RemoteTransport.remove(state.code, id, hostToken()).then(done, done);
    } else {
      CI.LocalTransport.remove(state.code, id);
      done();
    }
  }

  function admit(id) {
    var req = trayCache.filter(function (r) { return r.id === id; })[0];
    if (!req) { toast('That check-in is no longer waiting.'); refreshTray(); return; }
    run(function (s) {
      if (!C.addPlayer(s, req.name, req.level)) return { error: 'Could not add that player' };
      return { ok: true };
    }, true);
    removeRequest(id);
  }

  /* ---------- rendering: TV ---------- */

  var lastStarts = {};
  function renderTV() {
    var snap = C.publicSnapshot(state);
    var needsYou = state.courts.some(function (c) { return !c.match; }) && C.eligible(state).length >= 4;
    var courts = snap.courts.map(function (c) {
      var m = c.match, color = courtColor(c.n - 1);
      var flash = m && lastStarts[c.n] !== m.setAt ? ' flash' : '';
      if (m) lastStarts[c.n] = m.setAt;
      if (!m) {
        return '<article class="tv-court open" style="--cc:' + color + '"><h2>Court ' + c.n + '</h2>' +
          '<p class="tv-status">Open</p><p class="tv-sub">' + (C.eligible(state).length >= 4 ? 'Ready to call' : 'Waiting for four players') + '</p></article>';
      }
      var status = m.started ? 'In play' : 'Starting soon';
      var board = m.started
        ? (m.sa != null ? (m.sa + ' : ' + m.sb) : '0 : 0')
        : 'Get ready';
      var timer = m.started
        ? '<p class="tv-timer">Game <strong data-since="' + m.startedAt + '" data-kind="game">' + fmt(Date.now() - m.startedAt) + '</strong></p>'
        : '<p class="tv-timer">Please proceed to Court ' + c.n + '</p>';
      return '<article class="tv-court live' + flash + '" style="--cc:' + color + '"><div class="tv-court-top"><h2>Court ' + c.n + '</h2><span class="pill ' + (m.started ? 'live' : 'up') + '">' + status + '</span></div>' +
        '<p class="tv-team">' + m.a.map(esc).join(' &amp; ') + '</p>' +
        '<p class="tv-vs">vs</p>' +
        '<p class="tv-team">' + m.b.map(esc).join(' &amp; ') + '</p>' +
        '<p class="tv-score' + (m.started ? '' : ' tv-score-small') + '">' + board + '</p>' + timer + '</article>';
    }).join('');

    var queue = snap.queue.slice(0, 6).map(function (q) {
      var tag = q.upNext ? ' <span class="pill up">Up next</span>' : '';
      var wait = q.sitting ? '' : '<span class="tv-wait' + (q.long ? ' long' : '') + '" data-since="' + Math.round(Date.now() - q.waitMin * 60000) + '" data-kind="wait">' + fmt(q.waitMin * 60000) + '</span>';
      return '<li><span class="tv-name">' + esc(q.name) + '</span>' + tag + wait + '</li>';
    }).join('') || '<li class="muted">No one waiting</li>';

    var stand = snap.standings.slice(0, 5).map(function (p) {
      return '<tr><td class="num">' + p.rank + '</td><td>' + esc(p.name) + '</td><td class="num">' + p.points + '</td><td class="num">' + p.wins + '-' + p.losses + '</td></tr>';
    }).join('') || '<tr><td class="muted">Rankings appear after the first game</td></tr>';

    var last = state.log[0];
    var lastHtml = last ? '<span>Last result: ' + esc(last.a.join(' & ')) + ' ' + last.sa + '–' + last.sb + ' ' + esc(last.b.join(' & ')) + '</span>' : '<span class="muted">First game coming up</span>';
    var banner = needsYou ? '<div class="tv-needs">A court is free. Please head to it when called.</div>' : '';
    var hl = snap.highlights || {};
    function names(list) {
      if (!list || !list.length) return '';
      if (list.length <= 2) return list.map(esc).join(' &amp; ');
      return list.slice(0, 2).map(esc).join(' &amp; ') + ' +' + (list.length - 2);
    }
    var highlightsHtml = '<div class="tv-highlights">' +
      (hl.hotStreak
        ? '<div class="tv-hl hot"><span class="tv-hl-label">On fire</span><strong>' + names(hl.hotStreak.names) + '</strong><span>' + hl.hotStreak.n + ' wins in a row</span></div>'
        : '<div class="tv-hl"><span class="tv-hl-label">On fire</span><strong>No streak yet</strong><span>Two wins in a row shows here</span></div>') +
      (hl.bestStreak
        ? '<div class="tv-hl"><span class="tv-hl-label">Best streak</span><strong>' + names(hl.bestStreak.names) + '</strong><span>' + hl.bestStreak.n + ' wins in a row this session</span></div>'
        : '<div class="tv-hl"><span class="tv-hl-label">Best streak</span><strong>—</strong><span>Shows after two wins in a row</span></div>') +
      (hl.mostWins
        ? '<div class="tv-hl"><span class="tv-hl-label">Most wins</span><strong>' + names(hl.mostWins.names) + '</strong><span>' + hl.mostWins.wins + ' wins</span></div>'
        : '<div class="tv-hl"><span class="tv-hl-label">Most wins</span><strong>—</strong><span>Shows after the first game</span></div>') +
      '</div>';
    var calls = (state.log.length ? '' : '');

    $('#tv-root').innerHTML = '<div class="tv-wrap">' +
      '<div class="tv-head"><div><p class="tv-eyebrow">' + state.courts.length + ' courts · ' + snap.stats.waiting + ' waiting</p>' +
      '<h1>' + esc(state.name) + '</h1></div>' +
      '<div class="tv-clock"><span>Session time</span><strong data-since="' + (state.clockStart || '') + '" data-kind="clock">' + fmt(state.clockStart ? Date.now() - state.clockStart : 0) + '</strong></div></div>' +
      banner +
      '<div class="tv-courts">' + courts + '</div>' +
      highlightsHtml +
      '<div class="tv-grid">' +
        '<section class="tv-panel"><h2>Up next</h2><ol class="tv-list">' + queue + '</ol></section>' +
        '<section class="tv-panel"><h2>Rankings</h2><table class="tv-table"><tbody>' + stand + '</tbody></table></section>' +
        '<section class="tv-panel tv-join"><h2>Check in</h2><div id="tv-qr" class="tv-qr"></div>' +
          '<p>Scan with your phone to join the queue</p><p class="tv-code">Code <strong>' + esc(state.code) + '</strong></p></section>' +
      '</div>' +
      '<div class="tv-foot">' + lastHtml + (state.sponsor ? '<span class="tv-sponsor">' + esc(state.sponsor) + '</span>' : '') + '</div>' +
    '</div>';
    try {
      var qr = qrcode(0, 'M');
      qr.addData(joinUrl());
      qr.make();
      $('#tv-qr').innerHTML = qr.createSvgTag(5, 2, 'Check-in QR code');
    } catch (e) { /* the code is still shown as text */ }
    void calls;
  }

  /* ---------- timers: update every second without rebuilding the page ---------- */

  function tick() {
    var now = Date.now();
    document.querySelectorAll('[data-since]').forEach(function (el) {
      var since = Number(el.getAttribute('data-since'));
      if (!since) return;
      el.textContent = fmt(now - since);
    });
    checkSecondCalls();
  }

  /* ---------- export and copy ---------- */

  function exportBackup() {
    downloadText(JSON.stringify(state, null, 2), fileName(state.name, 'json'), 'application/json');
  }

  function copyText(text, doneMsg) {
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(text).then(function () { toast(doneMsg); },
        function () { fallbackCopy(text, doneMsg); });
    } else {
      fallbackCopy(text, doneMsg);
    }
  }
  function fallbackCopy(text, doneMsg) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    ta.remove();
    toast(ok ? doneMsg : 'Could not copy. Export a backup instead.');
  }

  function openTV() {
    window.open(location.pathname + '#tv', 'courtq-tv', 'popup,width=1280,height=760');
  }

  /* ---------- events ---------- */

  document.addEventListener('click', function (e) {
    if (isTV) return;
    var el = e.target.closest('[data-action]');
    if (!el) return;
    var act = el.getAttribute('data-action');
    var ci = parseInt(el.getAttribute('data-court'), 10);
    var id = el.getAttribute('data-id');
    // Close the More menu once something is chosen from it.
    var menu = el.closest('details.menu');
    if (menu) menu.removeAttribute('open');

    if (act === 'connection-check') return runConnectionCheck();
    if (act === 'undo') return undo();
    if (act === 'tv') return openTV();
    if (act === 'checkin') return openCheckin();
    if (act === 'close-checkin') return closeDialog('#checkin-dialog');
    if (act === 'copy-join') return copyText(joinUrl(), 'Check-in link copied');
    if (act === 'copy') return copyText(C.summaryText(state), 'Results copied');
    if (act === 'history-csv') return downloadText(C.csvHistory(state), fileName(state.name + ' history', 'csv'), 'text/csv');
    if (act === 'history-copy') return copyText(C.textHistory(state), 'Match history copied');
    if (act === 'past') { renderPast(); return openDialog('#past-dialog'); }
    if (act === 'close-past') return closeDialog('#past-dialog');
    if (act === 'past-csv' || act === 'past-copy') {
      var entry = loadArchive().filter(function (x) { return x.id === id; })[0];
      if (!entry) return toast('That session is no longer kept.');
      if (act === 'past-csv') return downloadText(C.csvHistory({ log: entry.log, name: entry.name }, entry.name), fileName(entry.name + ' ' + new Date(entry.endedAt).toISOString().slice(0, 10), 'csv'), 'text/csv');
      return copyText(C.textHistory({ log: entry.log, name: entry.name }, entry.name), 'Match history copied');
    }
    if (act === 'export') return exportBackup();
    if (act === 'import') return $('#import-file').click();
    if (act === 'admit') return admit(id);
    if (act === 'dismiss') return removeRequest(id);
    if (act === 'scorers') { renderScorers(); return openDialog('#scorer-dialog'); }
    if (act === 'close-scorer') return closeDialog('#scorer-dialog');
    if (act === 'new-scorer') {
      return run(function (s) {
        s.courts[ci].scorer = randomToken();
        return { ok: true };
      }, false);
    }
    if (act === 'copy-scorer') return copyText(scorerUrl(ci), 'Scorer link copied');
    if (act === 'pad-close') return closePad();
    if (act === 'win') return openPad(ci, el.getAttribute('data-side'));
    if (act === 'pad-switch') { if (pad) { pad.winner = pad.winner === 'a' ? 'b' : 'a'; renderPad(); } return; }
    if (act === 'pad-other') { if (pad) { pad.other = true; pad.otherScore = null; renderPad(); } return; }
    if (act === 'pad-win') {
      if (!pad) return;
      var v = parseInt(el.getAttribute('data-score'), 10);
      if (pad.other && pad.otherScore == null) { pad.otherScore = v; pad.winScore = v; }
      else { pad.winScore = v; pad.other = false; pad.otherScore = null; }
      try { localStorage.setItem(GAME_TO_KEY, String(pad.winScore)); } catch (x) { /* optional */ }
      renderPad();
      return;
    }
    if (act === 'pad-save') {
      if (!pad) return;
      var lose = parseInt(el.getAttribute('data-lose'), 10);
      var pi = pad.ci, winner = pad.winner, win = pad.winScore;
      closePad();
      return run(function (s) { return C.finishByWinner(s, pi, winner, win, lose); }, true);
    }
    if (act === 'review') {
      var card = document.querySelectorAll('.court')[ci];
      if (card) card.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }
    if (act === 'start') return run(function (s) { return C.startCourt(s, ci); }, false);
    if (act === 'begin') return run(function (s) { return C.startLineup(s, ci); }, false);
    if (act === 'keep') { swapOpen = null; return run(function (s) { return C.keepLineup(s, ci); }, false); }
    if (act === 'repair') { swapOpen = null; return run(function (s) { return C.repairLineup(s, ci); }, false); }
    if (act === 'change') {
      swapOpen = null;
      return run(function (s) {
        var r = C.changeLineup(s, ci);
        if (r.ok) r.lined = [ci];
        return r;
      }, false);
    }
    if (act === 'swap-open') {
      var out = el.getAttribute('data-id');
      swapOpen = (swapOpen && swapOpen.ci === ci && swapOpen.outId === out) ? null : { ci: ci, outId: out };
      renderCourts();
      return;
    }
    if (act === 'swap') {
      var outId = el.getAttribute('data-out'), inId = el.getAttribute('data-in');
      swapOpen = null;
      return run(function (s) { return C.swapPlayer(s, ci, outId, inId); }, false);
    }
    if (act === 'call') return callCourt(ci);
    if (act === 'accept-report') {
      var rep = scorerReports.filter(function (r) { return r.id === id; })[0];
      if (!rep) return;
      var idx = rep.court - 1;
      run(function (s) {
        var win = rep.sa > rep.sb ? 'a' : 'b';
        return C.finishByWinner(s, idx, win, Math.max(rep.sa, rep.sb), Math.min(rep.sa, rep.sb));
      }, true);
      CI.RemoteTransport.resolveResult(state.code, id, hostToken()).then(refreshReports, refreshReports);
      return;
    }
    if (act === 'dismiss-report') {
      CI.RemoteTransport.resolveResult(state.code, id, hostToken()).then(refreshReports, refreshReports);
      return;
    }
    if (act === 'cancel') {
      if (!window.confirm('Cancel this game? Its players go back to the front of the queue.')) return;
      return run(function (s) { return C.cancelMatch(s, ci); }, false);
    }
    if (act === 'fill') {
      return run(function (s) {
        var started = [];
        s.courts.forEach(function (c, i) {
          if (!c.match && C.startCourt(s, i).ok) started.push(i);
        });
        return { ok: true, lined: started };
      }, false);
    }
    if (act === 'bulk') {
      var text = $('#bulk').value;
      var added = 0;
      var r = run(function (s) {
        added = C.addPlayers(s, text, 3);
        return added ? { ok: true } : { error: 'Type at least one name' };
      }, true);
      if (r && r.ok) { $('#bulk').value = ''; toast('Added ' + added + ' player' + (added === 1 ? '' : 's')); }
      return;
    }
    if (act === 'sit') {
      var sitting = !playerOf(id).sittingOut;
      return run(function (s) { return C.setSittingOut(s, id, sitting); }, true);
    }
    if (act === 'remove') {
      if (!window.confirm('Remove ' + nameOf(id) + ' from the queue? Their past results stay in rankings.')) return;
      return run(function (s) { return C.removePlayer(s, id); }, false);
    }
    if (act === 'reset') {
      if (!window.confirm('End this session and start a new one? The session is kept under Past sessions on this device for 90 days.')) return;
      archiveSession(state);
      return run(function (s) {
        var fresh = C.newState({ courts: s.courts.length, mode: s.mode, auto: s.auto, name: 'Open Play', sponsor: s.sponsor });
        Object.keys(s).forEach(function (k) { delete s[k]; });
        Object.assign(s, fresh);
        return { ok: true };
      }, false);
    }
  });

  document.addEventListener('change', function (e) {
    if (isTV) return;
    var t = e.target;
    if (t.matches('[data-change="level"]')) {
      var id = t.getAttribute('data-id');
      run(function (s) { return C.setLevel(s, id, t.value); }, false);
      return;
    }
    if (t.id === 'court-count') {
      run(function (s) { return C.setCourtCount(s, t.value); }, true);
    } else if (t.id === 'mode') {
      run(function (s) { s.mode = t.value === 'level' ? 'level' : 'fair'; return { ok: true }; }, false);
    } else if (t.id === 'auto') {
      run(function (s) { s.auto = t.checked; return { ok: true }; }, true);
    } else if (t.id === 'sound') {
      localStorage.setItem(SOUND_KEY, t.checked ? '1' : '0');
    } else if (t.id === 'session-name') {
      run(function (s) { s.name = t.value.trim().slice(0, 60) || 'Open Play'; return { ok: true }; }, false);
    } else if (t.id === 'sponsor') {
      run(function (s) { s.sponsor = t.value.trim().slice(0, 80); return { ok: true }; }, false);
    } else if (t.id === 'import-file') {
      var file = t.files && t.files[0];
      t.value = '';
      if (!file) return;
      var reader = new FileReader();
      reader.onload = function () {
        var r = C.parseState(String(reader.result));
        if (r.error) { toast(r.error); return; }
        undoStack.push(JSON.stringify(state));
        state = r.state;
        if (!state.code) state.code = C.makeCode();
        save();
        render();
        toast('Backup restored');
      };
      reader.readAsText(file);
    }
  });

  $('#add-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var name = $('#new-name').value;
    var level = $('#new-level').value;
    var r = run(function (s) {
      return C.addPlayer(s, name, level) ? { ok: true } : { error: 'Type a name first' };
    }, true);
    if (r && r.ok) {
      $('#new-name').value = '';
      $('#new-name').focus();
    }
  });

  window.addEventListener('storage', function (e) {
    if (!e.key) return;
    if (e.key === KEY && e.newValue) {
      var r = C.parseState(e.newValue);
      if (r.state) { state = r.state; render(); }
    } else if (!isTV && e.key.indexOf(CI.PREFIX) === 0) {
      refreshTray();
    }
  });

  window.addEventListener('hashchange', applyRoute);

  function applyRoute() {
    isTV = location.hash === '#tv';
    render();
  }

  /* ---------- start ---------- */

  function init() {
    $('#new-level').innerHTML = levelOptions(3);
    var panel = document.querySelector('.menu-panel');
    if (panel && !document.getElementById('conn-btn')) {
      var cb = document.createElement('button');
      cb.type = 'button';
      cb.id = 'conn-btn';
      cb.setAttribute('data-action', 'connection-check');
      cb.textContent = 'Connection check';
      panel.insertBefore(cb, panel.firstChild);
    }
    state = loadState();
    save();
    applyRoute();
    refreshTray();
    refreshReports();
    publish();
    setInterval(tick, 1000);
    setInterval(function () {
      if (isTV) { renderTV(); return; }
      // Don't rebuild while someone is using a control in the queue or the score pad.
      var active = document.activeElement;
      var busy = active && active.closest && (active.closest('#queue-list') || active.closest('#pad'));
      if (!busy) { renderQueue(); renderBoard(); renderAlerts(); renderPreview(); }
      refreshTray();
      refreshReports();
    }, POLL_MS);
    setInterval(function () { if (isTV) renderTV(); }, 5000);
    if (navigator.serviceWorker && typeof navigator.serviceWorker.register === 'function') {
      navigator.serviceWorker.register('sw.js').catch(function () { /* offline support is optional */ });
    }
  }

  init();
})();
