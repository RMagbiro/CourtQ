/*
 * CourtQ core logic: pure functions with no DOM and no storage.
 * Exposes window.CourtQCore and is testable in Node.
 *
 * A court holds a "lineup": four players set on it. A lineup starts when the game begins.
 * A lineup that would repeat a partner or opponent for the third time is held until the
 * host reviews it (Re-pair, Swap, Change players or Keep it).
 */
(function (root) {
  'use strict';

  var VERSION = 1;
  var MAX_COURTS = 12;
  var POOL = 8;            // players at the front of the queue considered for each lineup
  var MAX_LOG = 200;
  var REPEAT_AT = 2;       // a pair that has already met this many times is flagged on the next meeting
  var LONG_WAIT_MIN = 20;  // waits this long show in red
  var DEFAULT_GAME_MIN = 12;

  function clamp(n, lo, hi) { return Math.max(lo, Math.min(hi, n)); }
  function isInt(n) { return typeof n === 'number' && isFinite(n) && Math.floor(n) === n; }
  function uid() { return 'p' + Math.random().toString(36).slice(2, 10); }
  function nameOf(state, id) { var p = state.players[id]; return p ? p.name : 'Unknown'; }

  // Short join code for QR check-in. No 0, 1, I or O, so it's easy to read aloud.
  var CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  function makeCode() {
    var out = '';
    for (var i = 0; i < 6; i++) out += CODE_CHARS.charAt(Math.floor(Math.random() * CODE_CHARS.length));
    return out;
  }

  function newState(opts) {
    opts = opts || {};
    var n = clamp(parseInt(opts.courts, 10) || 4, 1, MAX_COURTS);
    var courts = [];
    for (var i = 0; i < n; i++) courts.push({ match: null, scorer: null });
    return {
      v: VERSION,
      code: makeCode(),
      name: String(opts.name || 'Open Play').slice(0, 60),
      sponsor: String(opts.sponsor || '').slice(0, 80),
      mode: opts.mode === 'level' ? 'level' : 'fair',   // fair = pure rotation (default)
      auto: opts.auto !== false,
      players: {},
      queue: [],
      courts: courts,
      log: [],
      clockStart: null
    };
  }

  function addPlayer(state, name, level) {
    name = String(name || '').trim().slice(0, 40);
    if (!name) return null;
    var id = uid();
    state.players[id] = {
      id: id,
      name: name,
      level: clamp(Number(level) || 3, 1, 5),
      played: 0, wins: 0, losses: 0, pf: 0, pa: 0,
      partners: {}, opps: {},
      sittingOut: false,
      removed: false,
      queuedAt: Date.now(),
      lastWaitMin: null
    };
    state.queue.push(id);
    return id;
  }

  function addPlayers(state, text, level) {
    var count = 0;
    String(text || '').split(/\r?\n/).forEach(function (line) {
      if (addPlayer(state, line, level)) count++;
    });
    return count;
  }

  // Players in queue order who are available to be picked.
  function eligible(state) {
    return state.queue.filter(function (id) {
      var p = state.players[id];
      return p && !p.sittingOut;
    });
  }

  function pairCount(state, x, y, map) {
    var p = state.players[x];
    return p && p[map] ? (p[map][y] || 0) : 0;
  }

  // Which partnerships and opponent meetings in this lineup would be a repeat.
  // "times" is how many times it would be if the game goes ahead.
  function lineupRepeats(state, a, b) {
    var out = [];
    function add(kind, x, y) {
      var count = pairCount(state, x, y, kind === 'partner' ? 'partners' : 'opps');
      if (count >= REPEAT_AT) {
        out.push({ kind: kind, ids: [x, y], names: [nameOf(state, x), nameOf(state, y)], times: count + 1 });
      }
    }
    add('partner', a[0], a[1]);
    add('partner', b[0], b[1]);
    a.forEach(function (x) { b.forEach(function (y) { add('opp', x, y); }); });
    return out;
  }

  // Total of earlier meetings for the four players in a split. Lower is better.
  function splitRepeatScore(state, a, b) {
    var total = pairCount(state, a[0], a[1], 'partners') + pairCount(state, b[0], b[1], 'partners');
    a.forEach(function (x) { b.forEach(function (y) { total += pairCount(state, x, y, 'opps') * 0.5; }); });
    return total;
  }

  // Score one way of splitting four players into two teams. Lower is better.
  function scoreSplit(state, a, b, wait) {
    var P = state.players;
    var repeatPartners = (P[a[0]].partners[a[1]] || 0) + (P[b[0]].partners[b[1]] || 0);
    var repeatOpps = 0;
    a.forEach(function (x) { b.forEach(function (y) { repeatOpps += P[x].opps[y] || 0; }); });
    var gap = Math.abs((P[a[0]].level + P[a[1]].level) - (P[b[0]].level + P[b[1]].level)) / 2;
    var skillCost = state.mode === 'level' ? gap * 6 : 0;
    var score = repeatPartners * 10 + repeatOpps * 4 + skillCost + wait;
    var why = [];
    why.push(repeatPartners === 0 ? 'new partners' : 'a partner repeat');
    why.push(repeatOpps === 0 ? 'new opponents' : 'some repeat opponents');
    if (state.mode === 'level') why.push(gap === 0 ? 'evenly matched' : 'level gap ' + gap.toFixed(1));
    why.push(wait <= 6 ? 'longest waiting' : 'skipped ahead to avoid repeats');
    return { score: score, why: why };
  }

  // Choose the best four from the front of the queue and how to split them.
  // exclude: player ids that must not be chosen (used by Change players).
  function pickMatch(state, exclude) {
    exclude = exclude || [];
    var pool = eligible(state).filter(function (id) { return exclude.indexOf(id) === -1; }).slice(0, POOL);
    if (pool.length < 4) return null;
    var best = null;
    for (var i = 0; i < pool.length; i++) {
      for (var j = i + 1; j < pool.length; j++) {
        for (var k = j + 1; k < pool.length; k++) {
          for (var l = k + 1; l < pool.length; l++) {
            var ids = [pool[i], pool[j], pool[k], pool[l]];
            var wait = i + j + k + l;
            var splits = [
              [[ids[0], ids[1]], [ids[2], ids[3]]],
              [[ids[0], ids[2]], [ids[1], ids[3]]],
              [[ids[0], ids[3]], [ids[1], ids[2]]]
            ];
            for (var s = 0; s < splits.length; s++) {
              var scored = scoreSplit(state, splits[s][0], splits[s][1], wait);
              if (!best || scored.score < best.score) {
                best = { a: splits[s][0], b: splits[s][1], score: scored.score, why: scored.why };
              }
            }
          }
        }
      }
    }
    if (best) best.flags = lineupRepeats(state, best.a, best.b);
    return best;
  }

  // Keep partner and opponent counts symmetric. delta is +1 when a lineup is set, -1 when it's undone.
  function applyPairs(state, a, b, delta) {
    var P = state.players;
    function pair(x, y, map) {
      P[x][map][y] = (P[x][map][y] || 0) + delta;
      P[y][map][x] = (P[y][map][x] || 0) + delta;
    }
    pair(a[0], a[1], 'partners');
    pair(b[0], b[1], 'partners');
    a.forEach(function (x) { b.forEach(function (y) { pair(x, y, 'opps'); }); });
  }

  // Put a lineup on a court. Players leave the queue and their wait is recorded.
  function placeLineup(state, ci, pick) {
    var now = Date.now();
    var ids = pick.a.concat(pick.b);
    var waits = {}, queuedAt = {};
    ids.forEach(function (id) {
      var p = state.players[id];
      queuedAt[id] = p.queuedAt;
      waits[id] = p.queuedAt ? Math.round(((now - p.queuedAt) / 60000) * 10) / 10 : 0;
      p.lastWaitMin = waits[id];
      p.queuedAt = null;
    });
    state.queue = state.queue.filter(function (id) { return ids.indexOf(id) === -1; });
    applyPairs(state, pick.a, pick.b, 1);
    state.courts[ci].match = {
      a: pick.a.slice(), b: pick.b.slice(),
      sa: null, sb: null,
      setAt: now,
      startedAt: null,
      why: pick.why,
      waits: waits,
      queuedAt: queuedAt,
      kept: false
    };
  }

  // Start the game on a court whose lineup is set.
  function startLineup(state, ci) {
    var m = state.courts[ci] && state.courts[ci].match;
    if (!m) return { error: 'That court is empty' };
    if (m.startedAt) return { error: 'That game has already started' };
    m.startedAt = Date.now();
    if (!state.clockStart) state.clockStart = m.startedAt;
    return { ok: true, started: [ci] };
  }

  // Start a court: set the lineup and start it, unless it repeats a matchup and needs review.
  function startCourt(state, ci) {
    if (!state.courts[ci]) return { error: 'No such court' };
    if (state.courts[ci].match) return { error: 'That court is already in use' };
    var pick = pickMatch(state);
    if (!pick) return { error: 'Need four players who are not sitting out' };
    placeLineup(state, ci, pick);
    if (pick.flags.length) return { ok: true, lined: [ci], started: [], review: [ci] };
    startLineup(state, ci);
    return { ok: true, lined: [ci], started: [ci], review: [] };
  }

  // Fill every open court while auto-fill is on. Returns the courts that got a lineup.
  function fillCourts(state) {
    var lined = [];
    if (!state.auto) return lined;
    for (var ci = 0; ci < state.courts.length; ci++) {
      if (state.courts[ci].match) continue;
      var r = startCourt(state, ci);
      if (!r.ok) break;
      lined.push(ci);
    }
    return lined;
  }

  // Review options for a court with a lineup waiting: which fixes are worth offering.
  function repeatOptions(state, ci) {
    var m = state.courts[ci] && state.courts[ci].match;
    if (!m) return null;
    var flags = lineupRepeats(state, m.a, m.b);
    var current = splitRepeatScore(state, m.a, m.b);
    var ids = m.a.concat(m.b);
    var best = null;
    var splits = [
      [[ids[0], ids[1]], [ids[2], ids[3]]],
      [[ids[0], ids[2]], [ids[1], ids[3]]],
      [[ids[0], ids[3]], [ids[1], ids[2]]]
    ];
    splits.forEach(function (s) {
      var score = splitRepeatScore(state, s[0], s[1]);
      if (!best || score < best.score) best = { a: s[0], b: s[1], score: score };
    });
    var canRepair = best && best.score < current;
    var candidates = eligible(state).filter(function (id) { return ids.indexOf(id) === -1; });
    return {
      flags: flags,
      canRepair: !!canRepair,
      repairTo: canRepair ? best : null,
      waiting: candidates.map(function (id) { return { id: id, name: nameOf(state, id) }; })
    };
  }

  // Keep the lineup as it is: the warning clears for this lineup and the game starts.
  function keepLineup(state, ci) {
    var m = state.courts[ci] && state.courts[ci].match;
    if (!m) return { error: 'That court is empty' };
    m.kept = true;
    return startLineup(state, ci);
  }

  // Re-pair the same four players into a split with fewer earlier meetings.
  function repairLineup(state, ci) {
    var m = state.courts[ci] && state.courts[ci].match;
    if (!m || m.startedAt) return { error: 'That game is not waiting to start' };
    var ids = m.a.concat(m.b);
    var current = splitRepeatScore(state, m.a, m.b);
    var best = null;
    [[[ids[0], ids[1]], [ids[2], ids[3]]], [[ids[0], ids[2]], [ids[1], ids[3]]], [[ids[0], ids[3]], [ids[1], ids[2]]]]
      .forEach(function (s) {
        var score = splitRepeatScore(state, s[0], s[1]);
        if (!best || score < best.score) best = { a: s[0], b: s[1], score: score };
      });
    if (!best || best.score >= current) return { error: 'These four are already as mixed as they can be' };
    setTeams(state, ci, best.a, best.b);
    return { ok: true };
  }

  // Change one player in a waiting lineup for someone from the queue.
  // The player coming off goes back into the queue where the new player was, keeping their wait.
  function swapPlayer(state, ci, outId, inId) {
    var m = state.courts[ci] && state.courts[ci].match;
    if (!m || m.startedAt) return { error: 'That game is not waiting to start' };
    var inTeamA = m.a.indexOf(outId) !== -1, inTeamB = m.b.indexOf(outId) !== -1;
    if (!inTeamA && !inTeamB) return { error: 'That player is not in this game' };
    var inP = state.players[inId], outP = state.players[outId];
    var pos = state.queue.indexOf(inId);
    if (!inP || inP.removed || inP.sittingOut || pos === -1) return { error: 'That player is not waiting' };

    // Pair counts: remove the old lineup, change it, then count the new lineup.
    var a = m.a.map(function (id) { return id === outId ? inId : id; });
    var b = m.b.map(function (id) { return id === outId ? inId : id; });
    applyPairs(state, m.a, m.b, -1);

    // Waits: the incoming player's wait is recorded now; the outgoing player goes back in line.
    var now = Date.now();
    var inWait = inP.queuedAt ? Math.round(((now - inP.queuedAt) / 60000) * 10) / 10 : 0;
    m.waits = m.waits || {};
    m.queuedAt = m.queuedAt || {};
    m.waits[inId] = inWait;
    m.queuedAt[inId] = inP.queuedAt;
    inP.lastWaitMin = inWait;
    inP.queuedAt = null;
    var outSince = m.queuedAt[outId] || now;
    delete m.waits[outId];
    delete m.queuedAt[outId];
    outP.lastWaitMin = null;
    outP.queuedAt = outSince;
    state.queue[pos] = outId;

    m.a = a;
    m.b = b;
    applyPairs(state, m.a, m.b, 1);
    m.kept = false;
    m.why = scoreSplit(state, m.a, m.b, 0).why;
    return { ok: true };
  }

  // Change players: undo this lineup and pick another four from the rest of the queue.
  function changeLineup(state, ci) {
    var m = state.courts[ci] && state.courts[ci].match;
    if (!m || m.startedAt) return { error: 'That game is not waiting to start' };
    var before = JSON.parse(JSON.stringify(state));
    var ids = m.a.concat(m.b);
    cancelMatch(state, ci);
    var pick = pickMatch(state, ids);
    if (!pick) {
      // Not enough other players: restore the original lineup.
      state.players = before.players;
      state.queue = before.queue;
      state.courts = before.courts;
      state.clockStart = before.clockStart;
      return { error: 'No other players are waiting to take their place' };
    }
    placeLineup(state, ci, pick);
    return { ok: true, review: pick.flags.length ? [ci] : [] };
  }

  // Replace the teams of a waiting lineup, keeping the pair counts correct.
  function setTeams(state, ci, a, b) {
    var m = state.courts[ci].match;
    applyPairs(state, m.a, m.b, -1);
    m.a = a.slice();
    m.b = b.slice();
    applyPairs(state, m.a, m.b, 1);
    m.kept = false;
    m.why = scoreSplit(state, m.a, m.b, 0).why;
  }

  // Undo a lineup that was set on a court (game not started yet, or a game being cancelled).
  function cancelMatch(state, ci) {
    var court = state.courts[ci];
    if (!court || !court.match) return { error: 'That court is empty' };
    var m = court.match;
    applyPairs(state, m.a, m.b, -1);
    var ids = m.a.concat(m.b);
    ids.forEach(function (id) {
      var p = state.players[id];
      if (!p) return;
      p.queuedAt = (m.queuedAt && m.queuedAt[id]) || Date.now();
      p.lastWaitMin = null;
    });
    state.queue = ids.concat(state.queue);
    court.match = null;
    return { ok: true };
  }

  function record(p, pf, pa, won) {
    p.played++;
    p.pf += pf;
    p.pa += pa;
    if (won) p.wins++; else p.losses++;
  }

  // Finish a started game with the final score.
  function finishMatch(state, ci, rawA, rawB) {
    var court = state.courts[ci];
    if (!court || !court.match) return { error: 'That court is empty' };
    if (!court.match.startedAt) return { error: 'Start the game first' };
    if (rawA === '' || rawB === '' || rawA == null || rawB == null) return { error: 'Enter both scores' };
    var sa = Number(rawA), sb = Number(rawB);
    if (!isInt(sa) || !isInt(sb) || sa < 0 || sb < 0 || sa > 99 || sb > 99) {
      return { error: 'Scores must be whole numbers from 0 to 99' };
    }
    if (sa === sb) return { error: 'Scores cannot be tied' };

    var m = court.match, P = state.players, aWon = sa > sb;
    m.a.forEach(function (id) { record(P[id], sa, sb, aWon); });
    m.b.forEach(function (id) { record(P[id], sb, sa, !aWon); });

    var now = Date.now();
    var mins = m.startedAt ? Math.round(((now - m.startedAt) / 60000) * 10) / 10 : null;
    var ids = m.a.concat(m.b);
    state.log.unshift({
      at: now,
      mins: mins,
      waits: ids.map(function (id) { return m.waits && typeof m.waits[id] === 'number' ? m.waits[id] : 0; }),
      court: ci + 1,
      a: m.a.map(function (id) { return nameOf(state, id); }),
      b: m.b.map(function (id) { return nameOf(state, id); }),
      sa: sa, sb: sb
    });
    if (state.log.length > MAX_LOG) state.log.length = MAX_LOG;

    // Players rest at the back of the queue after a game, and their wait starts again.
    ids.forEach(function (id) { P[id].queuedAt = now; });
    state.queue = state.queue.concat(m.a, m.b);
    court.match = null;
    return { ok: true };
  }

  // Tap scoring: the winning side, the winner's score and the loser's score.
  function finishByWinner(state, ci, winner, winScore, loseScore) {
    var court = state.courts[ci];
    if (!court || !court.match) return { error: 'That court is empty' };
    var w = Number(winScore), l = Number(loseScore);
    if (!isInt(w) || !isInt(l)) return { error: 'Choose both scores' };
    if (w <= l) return { error: 'The winner needs more points' };
    return winner === 'b' ? finishMatch(state, ci, l, w) : finishMatch(state, ci, w, l);
  }

  // Players who will show a long wait in red.
  function setSittingOut(state, id, on) {
    var p = state.players[id];
    if (!p) return { error: 'Unknown player' };
    p.sittingOut = !!on;
    return { ok: true };
  }

  function setLevel(state, id, level) {
    var p = state.players[id];
    if (!p) return { error: 'Unknown player' };
    p.level = clamp(Number(level) || 3, 1, 5);
    return { ok: true };
  }

  function playerOnCourt(state, id) {
    return state.courts.some(function (c) {
      return c.match && (c.match.a.indexOf(id) !== -1 || c.match.b.indexOf(id) !== -1);
    });
  }

  function removePlayer(state, id) {
    var p = state.players[id];
    if (!p) return { error: 'Unknown player' };
    if (playerOnCourt(state, id)) return { error: 'Finish or cancel that game before removing this player' };
    state.queue = state.queue.filter(function (x) { return x !== id; });
    p.removed = true;
    p.sittingOut = false;
    return { ok: true };
  }

  function setCourtCount(state, n) {
    n = clamp(parseInt(n, 10) || 1, 1, MAX_COURTS);
    for (var i = n; i < state.courts.length; i++) {
      if (state.courts[i].match) return { error: 'Finish the games on the last courts first' };
    }
    state.courts = state.courts.slice(0, n);
    while (state.courts.length < n) state.courts.push({ match: null, scorer: null });
    return { ok: true };
  }

  // CourtQ points: 3 per win, 1 per loss, and a small bonus for point difference.
  function pointsOf(p) {
    return Math.round((p.wins * 3 + p.losses + (p.pf - p.pa) * 0.1) * 10) / 10;
  }

  function standings(state) {
    return Object.keys(state.players)
      .map(function (id) { return state.players[id]; })
      .filter(function (p) { return !p.removed || p.played > 0; })
      .sort(function (x, y) {
        return (pointsOf(y) - pointsOf(x)) ||
               ((y.pf - y.pa) - (x.pf - x.pa)) ||
               (x.played - y.played) ||
               x.name.localeCompare(y.name);
      });
  }

  // Average length of recent games, in minutes. Falls back to a typical game length.
  function avgGameMinutes(state) {
    var recent = state.log.filter(function (g) { return typeof g.mins === 'number' && g.mins > 0; }).slice(0, 10);
    if (!recent.length) return DEFAULT_GAME_MIN;
    var total = recent.reduce(function (sum, g) { return sum + g.mins; }, 0);
    return Math.max(3, total / recent.length);
  }

  // Estimated minutes until each eligible queued player starts.
  function estimateWaits(state) {
    var avg = avgGameMinutes(state);
    var now = Date.now();
    var free = state.courts.map(function (c) {
      if (!c.match) return 0;
      if (!c.match.startedAt) return avg;
      return Math.max(0, avg - (now - c.match.startedAt) / 60000);
    });
    var result = {};
    var list = eligible(state);
    for (var g = 0; g * 4 < list.length; g++) {
      free.sort(function (a, b) { return a - b; });
      var start = free[0];
      for (var i = g * 4; i < Math.min(list.length, g * 4 + 4); i++) {
        result[list[i]] = Math.round(start);
      }
      free[0] = start + avg;
    }
    return result;
  }

  // Minutes this player has been waiting in the queue, or 0 if they are on court or not queued.
  function waitingMinutes(state, id, now) {
    var p = state.players[id];
    if (!p || !p.queuedAt) return 0;
    return Math.round((((now || Date.now()) - p.queuedAt) / 60000) * 10) / 10;
  }

  // Next groups of four, for the "Queue 1, 2, 3" preview. Smaller rooms see fewer groups.
  function previewGroups(state) {
    var groups = state.courts.length <= 3 ? 2 : 3;
    var list = eligible(state);
    var out = [];
    for (var g = 0; g < groups; g++) {
      var slice = list.slice(g * 4, g * 4 + 4);
      if (!slice.length) break;
      out.push({ n: g + 1, names: slice.map(function (id) { return nameOf(state, id); }) });
    }
    return out;
  }


  // Session highlights for the TV: most wins, best win streak, and who is on a streak right now.
  // Built from the game log (oldest game first), so the numbers match the results shown.
  function sessionHighlights(state) {
    var games = state.log.slice().reverse();
    var streak = {};
    games.forEach(function (g) {
      var aWon = g.sa > g.sb;
      g.a.forEach(function (n) { track(n, aWon); });
      g.b.forEach(function (n) { track(n, !aWon); });
    });
    function track(name, won) {
      var s = streak[name] || { cur: 0, best: 0 };
      if (won) { s.cur += 1; s.best = Math.max(s.best, s.cur); } else { s.cur = 0; }
      streak[name] = s;
    }
    var names = Object.keys(streak);
    var out = { mostWins: null, bestStreak: null, hotStreak: null };
    if (!names.length) return out;

    // Most wins: the leader(s) by wins across the session.
    var wins = {};
    state.log.forEach(function (g) {
      var winners = g.sa > g.sb ? g.a : g.b;
      winners.forEach(function (n) { wins[n] = (wins[n] || 0) + 1; });
    });
    var topWins = Math.max.apply(null, Object.keys(wins).map(function (n) { return wins[n]; }).concat([0]));
    if (topWins > 0) {
      var leaders = Object.keys(wins).filter(function (n) { return wins[n] === topWins; });
      out.mostWins = { names: leaders, wins: topWins };
    }

    // Best streak: longest run of consecutive wins in the session.
    var bestN = 0, bestNames = [];
    names.forEach(function (n) {
      if (streak[n].best > bestN) { bestN = streak[n].best; bestNames = [n]; }
      else if (streak[n].best === bestN && bestN > 0) { bestNames.push(n); }
    });
    if (bestN >= 2) out.bestStreak = { names: bestNames, n: bestN };

    // Hot streak: the current run of wins, if it's at least two.
    var hotN = 0, hotNames = [];
    names.forEach(function (n) {
      if (streak[n].cur > hotN) { hotN = streak[n].cur; hotNames = [n]; }
      else if (streak[n].cur === hotN && hotN > 0) { hotNames.push(n); }
    });
    if (hotN >= 2) out.hotStreak = { names: hotNames, n: hotN };

    return out;
  }

  // Everything a phone needs to show the live session. No internal details such as pairings.
  function publicSnapshot(state, now) {
    now = now || Date.now();
    var waits = estimateWaits(state);
    var upIds = eligible(state).filter(function (id) { return waits[id] === 0; });
    var ranks = standings(state);
    var rankOf = {};
    ranks.forEach(function (p, i) { rankOf[p.id] = i + 1; });
    var names = function (ids) { return ids.map(function (id) { return nameOf(state, id); }); };
    var longest = 0;
    var queue = state.queue.filter(function (id) { return state.players[id]; }).map(function (id, pos) {
      var p = state.players[id];
      var w = waitingMinutes(state, id, now);
      if (!p.sittingOut && w > longest) longest = w;
      return {
        id: id, pos: pos + 1, name: p.name, level: p.level,
        waitMin: w, sitting: !!p.sittingOut, long: w >= LONG_WAIT_MIN,
        eta: p.sittingOut ? null : (typeof waits[id] === 'number' ? waits[id] : null),
        upNext: !p.sittingOut && upIds.indexOf(id) !== -1
      };
    });
    return {
      v: VERSION,
      code: state.code,
      name: state.name,
      sponsor: state.sponsor || '',
      mode: state.mode,
      updatedAt: now,
      clockStart: state.clockStart || null,
      courts: state.courts.map(function (c, ci) {
        var m = c.match;
        if (!m) return { n: ci + 1, match: null };
        var flags = lineupRepeats(state, m.a, m.b);
        return {
          n: ci + 1,
          match: {
            a: names(m.a), b: names(m.b),
            sa: m.sa, sb: m.sb,
            setAt: m.setAt,
            startedAt: m.startedAt,
            started: !!m.startedAt,
            review: !m.startedAt && flags.length > 0 && !m.kept,
            repeats: flags.map(function (f) { return { kind: f.kind, names: f.names, times: f.times }; }),
            waits: m.a.concat(m.b).map(function (id) { return m.waits && m.waits[id] || 0; })
          }
        };
      }),
      queue: queue,
      preview: previewGroups(state),
      standings: ranks.map(function (p) {
        return {
          id: p.id, rank: rankOf[p.id], name: p.name,
          wins: p.wins, losses: p.losses, played: p.played,
          diff: p.pf - p.pa, points: pointsOf(p)
        };
      }),
      log: state.log.slice(0, 40),
      highlights: sessionHighlights(state),
      stats: {
        waiting: queue.length,
        inPlay: state.courts.filter(function (c) { return c.match; }).length,
        courts: state.courts.length,
        games: state.log.length,
        longestWait: Math.round(longest * 10) / 10,
        avgGameMin: Math.round(avgGameMinutes(state) * 10) / 10
      }
    };
  }

  // Match history as a spreadsheet (CSV). One row per game.
  function csvCell(v) {
    var s = String(v == null ? '' : v);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  function historyRows(log, sessionName) {
    return log.slice().reverse().map(function (g, i) {
      var winner = g.sa > g.sb ? 'Team A' : 'Team B';
      return [sessionName, i + 1, 'Court ' + g.court, g.a.join(' & '), g.b.join(' & '), g.sa, g.sb, winner,
        g.at ? new Date(g.at).toISOString() : ''];
    });
  }
  function csvHistory(state, sessionName) {
    var head = ['Session', 'Game', 'Court', 'Team A', 'Team B', 'Score A', 'Score B', 'Winner', 'Finished'];
    var rows = [head].concat(historyRows(state.log, sessionName || state.name));
    return rows.map(function (r) { return r.map(csvCell).join(','); }).join('\r\n');
  }
  function textHistory(state, sessionName) {
    var lines = [(sessionName || state.name) + ' match history'];
    historyRows(state.log, sessionName || state.name).forEach(function (r) {
      lines.push(r[1] + '. ' + r[2] + ': ' + r[3] + ' ' + r[5] + '-' + r[6] + ' ' + r[4] + ' (winner: ' + r[7] + ')');
    });
    return lines.join('\n');
  }

  function summaryText(state) {
    var lines = [state.name + ' results'];
    standings(state).forEach(function (p, i) {
      var diff = p.pf - p.pa;
      lines.push((i + 1) + '. ' + p.name + '  ' + p.wins + '-' + p.losses + '  (' + (diff >= 0 ? '+' : '') + diff + ')');
    });
    return lines.join('\n');
  }

  function parseState(text) {
    var s;
    try { s = JSON.parse(text); } catch (e) { return { error: 'That file is not valid JSON.' }; }
    if (!s || s.v !== VERSION || !Array.isArray(s.courts) || !Array.isArray(s.queue) ||
        !s.players || typeof s.players !== 'object') {
      return { error: 'That file is not a CourtQ backup.' };
    }
    if (s.courts.length < 1 || s.courts.length > MAX_COURTS) {
      return { error: 'The backup has an invalid number of courts.' };
    }
    return { state: s };
  }

  var api = {
    VERSION: VERSION, MAX_COURTS: MAX_COURTS, REPEAT_AT: REPEAT_AT, LONG_WAIT_MIN: LONG_WAIT_MIN,
    newState: newState, makeCode: makeCode, addPlayer: addPlayer, addPlayers: addPlayers,
    eligible: eligible, pickMatch: pickMatch, lineupRepeats: lineupRepeats,
    startCourt: startCourt, startLineup: startLineup, fillCourts: fillCourts,
    repeatOptions: repeatOptions, keepLineup: keepLineup, repairLineup: repairLineup,
    swapPlayer: swapPlayer, changeLineup: changeLineup,
    finishMatch: finishMatch, finishByWinner: finishByWinner, cancelMatch: cancelMatch,
    setSittingOut: setSittingOut, setLevel: setLevel, removePlayer: removePlayer,
    setCourtCount: setCourtCount, standings: standings,
    summaryText: summaryText, parseState: parseState, nameOf: nameOf,
    estimateWaits: estimateWaits, avgGameMinutes: avgGameMinutes,
    waitingMinutes: waitingMinutes, publicSnapshot: publicSnapshot, pointsOf: pointsOf,
    previewGroups: previewGroups, csvHistory: csvHistory, textHistory: textHistory, sessionHighlights: sessionHighlights
  };

  root.CourtQCore = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
