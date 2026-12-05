/*
 * QR check-in and live sync.
 *
 * Two ways to move data between the player's phone and the host:
 *   RemoteTransport: talks to the live session API (netlify/functions/courtq.js).
 *                    Works across phones once the site runs on Netlify with functions.
 *   LocalTransport:  same browser only. Used when the API can't be reached (for example, when
 *                    the files are opened from a folder on the computer).
 */
(function (root) {
  'use strict';

  var PREFIX = 'courtq.checkins.';
  var API = '/.netlify/functions/courtq';
  var CODE_RE = /^[A-HJ-NP-Z2-9]{6}$/;

  function validCode(code) {
    return typeof code === 'string' && CODE_RE.test(code);
  }

  // Clean up what a player typed. Returns {ok, value} or {ok:false, error}.
  function sanitize(name, level) {
    var clean = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 40);
    if (!clean) return { ok: false, error: 'Please enter your name.' };
    var lv = Number(level);
    if (!isFinite(lv) || lv < 1 || lv > 5) return { ok: false, error: 'Please choose your level.' };
    return { ok: true, value: { name: clean, level: Math.round(lv * 2) / 2 } };
  }

  /* ---------- same browser ---------- */

  function readAll(code) {
    try {
      var raw = localStorage.getItem(PREFIX + code);
      var list = raw ? JSON.parse(raw) : [];
      return Array.isArray(list) ? list : [];
    } catch (e) { return []; }
  }

  function writeAll(code, list) {
    try { localStorage.setItem(PREFIX + code, JSON.stringify(list)); return true; }
    catch (e) { return false; }
  }

  var LocalTransport = {
    name: 'local',
    send: function (code, req) {
      if (!validCode(code)) return { ok: false, error: 'That check-in code is not valid.' };
      var check = sanitize(req.name, req.level);
      if (!check.ok) return check;
      var list = readAll(code);
      if (list.length >= 200) return { ok: false, error: 'Check-in is full. Please ask the host.' };
      var entry = { id: 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), name: check.value.name, level: check.value.level, at: Date.now() };
      list.push(entry);
      if (!writeAll(code, list)) return { ok: false, error: 'Could not send your check-in. Try again.' };
      return { ok: true, entry: entry };
    },
    list: function (code) { return readAll(code); },
    remove: function (code, id) {
      writeAll(code, readAll(code).filter(function (r) { return r.id !== id; }));
    }
  };

  /* ---------- live session API ---------- */

  function request(method, url, body, token) {
    var opts = { method: method, headers: {} };
    if (body) {
      opts.headers['content-type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    if (token) opts.headers['x-host-token'] = token;
    return fetch(url, opts).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) {
          var err = new Error(data.error || ('Request failed (' + res.status + ')'));
          err.status = res.status;
          throw err;
        }
        return data;
      });
    });
  }

  var RemoteTransport = {
    name: 'remote',
    // Host publishes the live snapshot. First call registers the host token.
    publish: function (code, token, snapshot, scorers) {
      return request('POST', API, { action: 'put', code: code, snapshot: snapshot, scorers: scorers || [] }, token);
    },
    // A court scorer sends the final score for their court.
    result: function (code, court, token, sa, sb) {
      return request('POST', API, { action: 'result', code: code, court: court, token: token, sa: sa, sb: sb });
    },
    // Host reads and resolves scorer results.
    results: function (code, token) {
      return request('GET', API + '?code=' + encodeURIComponent(code) + '&results=1', null, token)
        .then(function (data) { return data.results || []; });
    },
    resolveResult: function (code, id, token) {
      return request('POST', API, { action: 'resolve-result', code: code, id: id }, token);
    },
    // Phones read the live snapshot.
    snapshot: function (code) {
      return request('GET', API + '?code=' + encodeURIComponent(code));
    },
    // Phones check in.
    send: function (code, req) {
      var check = sanitize(req.name, req.level);
      if (!check.ok) return Promise.resolve(check);
      return request('POST', API, { action: 'checkin', code: code, name: check.value.name, level: check.value.level })
        .then(function (data) { return { ok: true, entry: data.entry }; });
    },
    // Host lists and resolves check-ins.
    list: function (code, token) {
      return request('GET', API + '?code=' + encodeURIComponent(code) + '&list=1', null, token)
        .then(function (data) { return data.checkins || []; });
    },
    remove: function (code, id, token) {
      return request('POST', API, { action: 'resolve', code: code, id: id }, token);
    }
  };

  root.CourtQCheckin = {
    PREFIX: PREFIX,
    API: API,
    validCode: validCode,
    sanitize: sanitize,
    LocalTransport: LocalTransport,
    RemoteTransport: RemoteTransport
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = root.CourtQCheckin;
})(typeof window !== 'undefined' ? window : globalThis);
