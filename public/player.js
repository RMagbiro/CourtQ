/*
 * Phone view for players: live courts, queue, rankings, and check-in.
 * Reads the host's published snapshot every few seconds from the live session API.
 */
(function () {
  'use strict';

  var CI = window.CourtQCheckin;
  var code = (new URLSearchParams(location.search).get('code') || '').toUpperCase();
  var POLL_MS = 4000;
  var ME_KEY = 'courtq.me.' + code;
  var snap = null;
  var live = false;

  function $(s) { return document.querySelector(s); }
  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function fmt(ms) {
    if (!ms || ms < 0) ms = 0;
    var total = Math.floor(ms / 1000);
    var h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
    var pad = function (n) { return (n < 10 ? '0' : '') + n; };
    return (h ? h + ':' : '') + pad(m) + ':' + pad(s);
  }
  function minsText(m) {
    if (m == null) return '';
    if (m < 1) return 'under a minute';
    return Math.round(m) + ' min';
  }
  function me() {
    try { return JSON.parse(localStorage.getItem(ME_KEY) || 'null'); } catch (e) { return null; }
  }
  function sameName(a, b) { return String(a).trim().toLowerCase() === String(b).trim().toLowerCase(); }

  /* ---------- rendering ---------- */

  function renderHeader() {
    $('#ph-name').textContent = snap.name;
    $('#ph-code').textContent = 'Session ' + snap.code;
    var st = snap.stats;
    $('#ph-meta').textContent = st.courts + ' courts · ' + st.inPlay + ' in play · ' + st.waiting + ' waiting · ' + st.games + ' games';
    $('#ph-clock').setAttribute('data-since', snap.clockStart || '');
    $('#ph-clock').setAttribute('data-kind', 'clock');
    $('#p-sponsor').textContent = snap.sponsor || '';
  }

  function renderCourts() {
    $('#p-courts').innerHTML = snap.courts.map(function (c) {
      var m = c.match;
      if (!m) {
        return '<article class="p-court open"><header><h3>Court ' + c.n + '</h3><span class="pill quiet">Open</span></header>' +
          '<p class="small muted">Next game starts when four players are ready.</p></article>';
      }
      var score = (m.sa == null ? '–' : m.sa) + ' : ' + (m.sb == null ? '–' : m.sb);
      return '<article class="p-court live"><header><h3>Court ' + c.n + '</h3>' +
        '<span class="pill live">In play</span></header>' +
        '<div class="p-teams"><div>' + m.a.map(esc).join(' <span class="sep">&amp;</span> ') + '</div>' +
        '<div class="vs">vs</div><div>' + m.b.map(esc).join(' <span class="sep">&amp;</span> ') + '</div></div>' +
        '<div class="p-timer"><span>Game time</span><strong data-since="' + m.startedAt + '" data-kind="game">' + fmt(Date.now() - m.startedAt) + '</strong></div>' +
        '<p class="small muted">Score ' + score + '</p></article>';
    }).join('') || '<p class="muted">No courts yet.</p>';
  }

  function renderQueue() {
    var list = snap.queue.slice(0, 12);
    if (!list.length) { $('#p-queue').innerHTML = '<li class="empty-note">No one waiting right now.</li>'; return; }
    $('#p-queue').innerHTML = list.map(function (q) {
      var tag = q.sitting ? '<span class="pill quiet">Sitting out</span>' :
        (q.upNext ? '<span class="pill up">Next up</span>' : '');
      var wait = q.sitting ? '' :
        '<div class="p-wait"><strong data-since="' + Math.round(Date.now() - q.waitMin * 60000) + '" data-kind="wait">' + fmt(q.waitMin * 60000) + '</strong><span>waiting</span></div>';
      return '<li class="p-row' + (q.upNext ? ' up' : '') + (q.long ? ' long' : '') + '"><span class="pos">' + q.pos + '</span>' +
        '<div class="who"><strong>' + esc(q.name) + '</strong> ' + tag +
        '<div class="small muted">Level ' + q.level.toFixed(1) + '</div></div>' + wait + '</li>';
    }).join('');
  }

  function renderRank() {
    if (!snap.standings.length) { $('#p-rank').innerHTML = '<p class="muted">Rankings appear after the first game.</p>'; return; }
    $('#p-rank').innerHTML = '<table class="p-table"><thead><tr><th>#</th><th>Player</th><th class="num">Pts</th><th class="num">W-L</th></tr></thead><tbody>' +
      snap.standings.slice(0, 20).map(function (p) {
        return '<tr><td>' + p.rank + '</td><td>' + esc(p.name) + '</td><td class="num">' + p.points + '</td><td class="num">' + p.wins + '-' + p.losses + '</td></tr>';
      }).join('') + '</tbody></table>';
  }

  function renderMe() {
    var mine = me();
    var card = $('#me-card');
    if (!mine) { card.hidden = true; return; }
    card.hidden = false;
    var q = snap.queue.filter(function (x) { return sameName(x.name, mine.name); })[0];
    var onCourt = null;
    snap.courts.forEach(function (c) {
      if (c.match && c.match.a.concat(c.match.b).some(function (n) { return sameName(n, mine.name); })) onCourt = c;
    });
    var rank = snap.standings.filter(function (p) { return sameName(p.name, mine.name); })[0];
    var html = '';
    if (onCourt) {
      html = '<p class="big-line">You\'re on <strong>Court ' + onCourt.n + '</strong> now.</p>' +
        '<p class="small muted">Game time <span data-since="' + onCourt.match.startedAt + '" data-kind="game">' + fmt(Date.now() - onCourt.match.startedAt) + '</span></p>';
    } else if (q) {
      html = '<p class="big-line">You\'re <strong>#' + q.pos + '</strong> in the queue.</p>' +
        '<p class="small muted">Waiting <span data-since="' + Math.round(Date.now() - q.waitMin * 60000) + '" data-kind="wait">' + fmt(q.waitMin * 60000) + '</span>' +
        (q.eta != null && q.eta > 0 ? ' · about ' + q.eta + ' min until your game' : (q.eta === 0 ? ' · you\'re next' : '')) + '</p>';
    } else {
      html = '<p class="big-line">Not in the queue yet.</p><p class="small muted">If you\'ve checked in, the host will add you shortly.</p>';
    }
    if (rank) html += '<p class="small muted">Rank #' + rank.rank + ' · ' + rank.points + ' points</p>';
    $('#me-body').innerHTML = html;
  }

  function render() {
    renderHeader();
    renderCourts();
    renderQueue();
    renderRank();
    renderMe();
    tick();
  }

  // Count the timers on screen every second without rebuilding the page.
  function tick() {
    var now = Date.now();
    document.querySelectorAll('[data-since]').forEach(function (el) {
      var since = Number(el.getAttribute('data-since'));
      if (!since) return;
      el.textContent = fmt(now - since);
    });
  }

  /* ---------- live data ---------- */

  function setLive(on, text) {
    live = on;
    var pill = $('#live-pill');
    pill.textContent = text;
    pill.classList.toggle('on', on);
  }

  function poll() {
    if (!CI.validCode(code)) {
      $('#ph-name').textContent = 'This link is not valid';
      setLive(false, 'Invalid code');
      return;
    }
    CI.RemoteTransport.snapshot(code).then(function (data) {
      snap = data.snapshot;
      setLive(true, 'Live');
      render();
    }).catch(function (err) {
      if (err.status === 404) {
        $('#ph-name').textContent = 'Waiting for the host';
        $('#ph-meta').textContent = 'The host hasn\'t started this session yet. Keep this page open.';
        setLive(false, 'Not live yet');
      } else {
        setLive(false, 'Offline');
      }
    });
  }

  /* ---------- check-in ---------- */

  function showCheckinForm() {
    var mine = me();
    $('#checkin-card').hidden = !!mine;
    if (mine) $('#checkin-note').textContent = 'Checked in as ' + mine.name + '.';
    $('#checkin-note').hidden = !mine;
  }

  $('#checkin-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var err = $('#checkin-error');
    var name = $('#p-name').value;
    var level = $('#p-level').value;
    var check = CI.sanitize(name, level);
    if (!check.ok) { err.textContent = check.error; err.hidden = false; return; }
    err.hidden = true;
    var button = e.target.querySelector('button');
    button.disabled = true;
    CI.RemoteTransport.send(code, { name: check.value.name, level: check.value.level }).then(function (res) {
      finishCheckin(check.value, res.ok, res.error);
    }).catch(function (fail) {
      // The live API can't be reached (for example, the site is not on Netlify yet).
      // Fall back to this browser so the check-in is at least kept on this device.
      if (fail.status && fail.status !== 404) {
        button.disabled = false;
        err.textContent = fail.message;
        err.hidden = false;
        return;
      }
      var local = CI.LocalTransport.send(code, { name: check.value.name, level: check.value.level });
      finishCheckin(check.value, local.ok, local.error, true);
    });
    function finishCheckin(value, ok, error, localOnly) {
      if (!ok) { button.disabled = false; err.textContent = error || 'Could not check in.'; err.hidden = false; return; }
      localStorage.setItem(ME_KEY, JSON.stringify({ name: value.name, level: value.level }));
      showCheckinForm();
      if (localOnly) $('#checkin-note').textContent = 'Saved on this device only. Live check-in isn\'t connected yet.';
      render();
      poll();
    }
  });

  /* ---------- match history download ---------- */

  function csvCell(v) {
    var s = String(v == null ? '' : v);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  function downloadHistory() {
    if (!snap || !snap.log.length) return;
    var head = ['Session', 'Game', 'Court', 'Team A', 'Team B', 'Score A', 'Score B', 'Winner', 'Finished'];
    var rows = [head].concat(snap.log.slice().reverse().map(function (g, i) {
      return [snap.name, i + 1, 'Court ' + g.court, g.a.join(' & '), g.b.join(' & '), g.sa, g.sb,
        g.sa > g.sb ? 'Team A' : 'Team B', g.at ? new Date(g.at).toISOString() : ''];
    }));
    var csv = rows.map(function (r) { return r.map(csvCell).join(','); }).join('\r\n');
    var blob = new Blob([csv], { type: 'text/csv' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = 'courtq-' + snap.code + '-history.csv';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }
  var histBtn = document.getElementById('history-btn');
  if (histBtn) histBtn.addEventListener('click', downloadHistory);

  /* ---------- timers and start ---------- */

  setInterval(tick, 1000);
  setInterval(poll, POLL_MS);
  showCheckinForm();
  poll();
})();
