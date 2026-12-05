/*
 * Court scorer page. A volunteer opens the link for one court, picks the winner and the
 * final score, and sends it. The host confirms it before it counts.
 */
(function () {
  'use strict';

  var CI = window.CourtQCheckin;
  var params = new URLSearchParams(location.search);
  var code = (params.get('code') || '').toUpperCase();
  var court = parseInt(params.get('court'), 10);
  var token = params.get('token') || '';
  var POLL_MS = 4000;
  var snap = null;
  var pad = null;   // { winner: 'a'|'b', winScore, other, otherScore }

  function $(s) { return document.querySelector(s); }
  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function courtState() {
    if (!snap) return null;
    var c = snap.courts.filter(function (x) { return x.n === court; })[0];
    return c ? c.match : null;
  }

  function render() {
    var m = courtState();
    $('#scorer-court').textContent = 'Court ' + court;
    $('#sc-eyebrow').textContent = snap ? snap.name : 'Court scorer';
    if (!snap) return;
    if (!m) {
      $('#sc-title').textContent = 'Court ' + court + ' is open';
      $('#sc-status').textContent = 'The next game will appear here when it is called.';
      $('#sc-game').hidden = true;
      return;
    }
    if (!m.started) {
      $('#sc-title').textContent = 'Court ' + court + ' is set';
      $('#sc-status').textContent = 'The game has not started yet. Scores can be entered once it is in play.';
      $('#sc-game').hidden = true;
      return;
    }
    $('#sc-title').textContent = 'Court ' + court;
    $('#sc-status').textContent = 'In play';
    $('#sc-game').hidden = false;
    $('#sc-teams').innerHTML =
      '<p class="sc-team"><span class="tag">A</span> ' + m.a.map(esc).join(' &amp; ') + '</p>' +
      '<p class="sc-team"><span class="tag">B</span> ' + m.b.map(esc).join(' &amp; ') + '</p>';
    renderPad(m);
  }

  function renderPad(m) {
    if (!pad) pad = { winner: null, winScore: 11, other: false, otherScore: null };
    var names = function (side) { return side === 'a' ? m.a.map(esc).join(' & ') : m.b.map(esc).join(' & '); };
    var html = '';
    if (!pad.winner) {
      html = '<div class="pad-row big-row">' +
        '<button class="pad-btn winner" type="button" data-w="a">Team A won</button>' +
        '<button class="pad-btn winner" type="button" data-w="b">Team B won</button></div>';
    } else {
      var otherLabel = pad.other && pad.otherScore != null ? 'Other · ' + pad.otherScore : 'Other';
      var btn = function (v, label) {
        return '<button class="pad-btn' + (pad.winScore === v && !pad.other ? ' on' : '') + '" type="button" data-score="' + v + '">' + label + '</button>';
      };
      html = '<p class="sc-winner">' + (pad.winner === 'a' ? 'Team A' : 'Team B') + ' won · ' + names(pad.winner) + '</p>' +
        '<button class="btn glass small" type="button" data-switch="1">Switch winner</button>' +
        '<p class="small muted">Winning team\'s score</p>' +
        '<div class="pad-row">' + btn(11, '11') + btn(15, '15') + btn(21, '21') + btn(12, 'Deuce 12–10') + btn(13, 'Deuce 13–11') +
        '<button class="pad-btn' + (pad.other ? ' on' : '') + '" type="button" data-other="1">' + esc(otherLabel) + '</button></div>';
      if (pad.other && pad.otherScore == null) {
        var nums = '';
        for (var v = 2; v <= 30; v++) nums += '<button class="pad-num" type="button" data-score="' + v + '">' + v + '</button>';
        html += '<p class="small muted">Points for the winning team</p><div class="pad-grid">' + nums + '</div>';
      } else {
        var lose = '';
        for (var k = 0; k < pad.winScore - 1; k++) lose += '<button class="pad-num" type="button" data-lose="' + k + '">' + k + '</button>';
        html += '<p class="small muted">Tap the points the other team reached. That sends the score.</p><div class="pad-grid">' + lose + '</div>';
      }
    }
    $('#sc-pad').innerHTML = html;
  }

  function send(sa, sb) {
    var btns = document.querySelectorAll('#sc-pad button');
    btns.forEach(function (b) { b.disabled = true; });
    CI.RemoteTransport.result(code, court, token, sa, sb).then(function () {
      $('#sc-game').hidden = true;
      $('#sc-done').hidden = false;
      $('#sc-done-text').textContent = 'Team ' + (sa > sb ? 'A' : 'B') + ' won ' + Math.max(sa, sb) + '–' + Math.min(sa, sb) + '. The host will confirm it.';
    }).catch(function (err) {
      btns.forEach(function (b) { b.disabled = false; });
      $('#sc-status').textContent = err.status === 403
        ? 'This scorer link is no longer valid. Ask the host for a new one.'
        : 'Could not send the score. Check your connection and try again.';
    });
  }

  $('#sc-pad').addEventListener('click', function (e) {
    var b = e.target.closest('button');
    if (!b) return;
    var m = courtState();
    if (!m || !pad) return;
    if (b.hasAttribute('data-w')) { pad.winner = b.getAttribute('data-w'); pad.other = false; pad.otherScore = null; renderPad(m); return; }
    if (b.hasAttribute('data-switch')) { pad.winner = pad.winner === 'a' ? 'b' : 'a'; renderPad(m); return; }
    if (b.hasAttribute('data-other')) { pad.other = true; pad.otherScore = null; renderPad(m); return; }
    if (b.hasAttribute('data-score')) {
      var v = parseInt(b.getAttribute('data-score'), 10);
      if (pad.other && pad.otherScore == null) { pad.otherScore = v; pad.winScore = v; }
      else { pad.winScore = v; pad.other = false; pad.otherScore = null; }
      renderPad(m);
      return;
    }
    if (b.hasAttribute('data-lose')) {
      var lose = parseInt(b.getAttribute('data-lose'), 10);
      var win = pad.winScore;
      var sa = pad.winner === 'a' ? win : lose;
      var sb = pad.winner === 'a' ? lose : win;
      send(sa, sb);
    }
  });

  $('#sc-again').addEventListener('click', function () {
    pad = null;
    $('#sc-done').hidden = true;
    $('#sc-game').hidden = false;
    render();
  });

  function poll() {
    if (!CI.validCode(code) || !(court >= 1 && court <= 12) || !token) {
      $('#sc-title').textContent = 'This scorer link is not valid';
      $('#sc-status').textContent = 'Ask the host for the link again.';
      return;
    }
    CI.RemoteTransport.snapshot(code).then(function (data) {
      snap = data.snapshot;
      render();
    }).catch(function (err) {
      if (err.status === 404) {
        $('#sc-title').textContent = 'Waiting for the host';
        $('#sc-status').textContent = 'The host hasn\'t started this session yet.';
      } else {
        $('#sc-status').textContent = 'Offline. Trying again…';
      }
    });
  }

  poll();
  setInterval(poll, POLL_MS);
})();
