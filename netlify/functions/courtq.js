/*
 * CourtQ live session API (Netlify Function, storage in Netlify Blobs).
 *
 *   GET  ?code=ABC234                 public snapshot of the live session (phones read this)
 *   GET  ?code=ABC234&list=1          check-in requests (host only, needs X-Host-Token)
 *   POST {action:"put", code, snapshot}      host publishes the snapshot (needs X-Host-Token)
 *   POST {action:"checkin", code, name, level}   a player checks in from their phone
 *   POST {action:"resolve", code, id}        host admits or dismisses a request (needs X-Host-Token)
 *   POST {action:"put", ..., scorers}        the host also publishes the court scorer tokens
 *   POST {action:"result", code, court, token, sa, sb}   a court scorer sends a final score
 *   GET  ?code=ABC234&results=1              pending scorer results (host only)
 *   POST {action:"resolve-result", code, id} host accepts or dismisses a scorer result (host only)
 *
 * The first "put" for a code registers its host token. Every later write must present it.
 */
'use strict';

const CODE_RE = /^[A-HJ-NP-Z2-9]{6}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;
const MAX_SNAPSHOT_BYTES = 200 * 1024;
const MAX_CHECKINS = 200;
const MAX_RESULTS = 100;

function reply(status, body) {
  return {
    statusCode: status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    body: JSON.stringify(body)
  };
}

function header(event, name) {
  const h = event.headers || {};
  return h[name] || h[name.toLowerCase()] || '';
}

function cleanName(name) {
  return String(name || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);
}

function cleanLevel(level) {
  const n = Number(level);
  if (!isFinite(n) || n < 1 || n > 5) return null;
  return Math.round(n * 2) / 2;
}

function newId() {
  return 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

// storeFactory returns an object with get(key), set(key, value), delete(key).
function createHandler(storeFactory) {
  return async function handler(event) {
    const store = storeFactory();
    const q = event.queryStringParameters || {};
    const token = header(event, 'x-host-token');
    const sKey = (code) => 's:' + code;
    const cKey = (code) => 'c:' + code;
    const rKey = (code) => 'r:' + code;

    if (event.httpMethod === 'GET') {
      const code = String(q.code || '');
      if (!CODE_RE.test(code)) return reply(400, { error: 'Invalid session code.' });
      const session = await store.get(sKey(code));
      if (q.results) {
        if (!session || !TOKEN_RE.test(token) || token !== session.token) return reply(403, { error: 'Not the host.' });
        const results = (await store.get('r:' + code)) || [];
        return reply(200, { results: results });
      }
      if (q.list) {
        if (!session || !TOKEN_RE.test(token) || token !== session.token) return reply(403, { error: 'Not the host.' });
        const list = (await store.get(cKey(code))) || [];
        return reply(200, { checkins: list });
      }
      if (!session) return reply(404, { error: 'No live session with that code yet.' });
      return reply(200, { snapshot: session.snapshot, updatedAt: session.updatedAt });
    }

    if (event.httpMethod !== 'POST') return reply(405, { error: 'Method not allowed.' });

    let body;
    try { body = JSON.parse(event.body || '{}'); }
    catch (e) { return reply(400, { error: 'Request body is not valid JSON.' }); }
    const code = String(body.code || '');
    if (!CODE_RE.test(code)) return reply(400, { error: 'Invalid session code.' });

    if (body.action === 'checkin') {
      const name = cleanName(body.name);
      const level = cleanLevel(body.level);
      if (!name) return reply(400, { error: 'Please enter your name.' });
      if (level === null) return reply(400, { error: 'Please choose your level.' });
      const list = (await store.get(cKey(code))) || [];
      if (list.length >= MAX_CHECKINS) return reply(409, { error: 'Check-in is full. Please ask the host.' });
      const entry = { id: newId(), name, level, at: Date.now() };
      list.push(entry);
      await store.set(cKey(code), list);
      return reply(200, { ok: true, entry });
    }

    if (body.action === 'put') {
      if (!TOKEN_RE.test(token)) return reply(403, { error: 'Missing host token.' });
      const snapshot = body.snapshot;
      if (!snapshot || typeof snapshot !== 'object') return reply(400, { error: 'Missing snapshot.' });
      if (JSON.stringify(snapshot).length > MAX_SNAPSHOT_BYTES) return reply(413, { error: 'Snapshot too large.' });
      const existing = await store.get(sKey(code));
      if (existing && existing.token !== token) return reply(403, { error: 'This session belongs to another host.' });
      const scorers = Array.isArray(body.scorers)
        ? body.scorers
            .filter((x) => x && Number.isInteger(x.n) && x.n >= 1 && x.n <= 12 && TOKEN_RE.test(String(x.token || '')))
            .slice(0, 12)
            .map((x) => ({ n: x.n, token: String(x.token) }))
        : [];
      const record = { token: token, snapshot: snapshot, scorers: scorers, updatedAt: Date.now() };
      await store.set(sKey(code), record);
      return reply(200, { ok: true, updatedAt: record.updatedAt });
    }

    if (body.action === 'result') {
      const session = await store.get(sKey(code));
      if (!session) return reply(404, { error: 'No live session with that code yet.' });
      const court = Number(body.court);
      const token = String(body.token || '');
      const scorer = (session.scorers || []).filter((x) => x.n === court && x.token === token)[0];
      if (!scorer) return reply(403, { error: 'This scorer link is not valid for this court.' });
      const sa = Number(body.sa), sb = Number(body.sb);
      if (!Number.isInteger(sa) || !Number.isInteger(sb) || sa < 0 || sb < 0 || sa > 99 || sb > 99) {
        return reply(400, { error: 'Scores must be whole numbers from 0 to 99.' });
      }
      if (sa === sb) return reply(400, { error: 'Scores cannot be tied.' });
      const list = (await store.get(rKey(code))) || [];
      if (list.length >= MAX_RESULTS) return reply(409, { error: 'Too many results waiting. Ask the host.' });
      const entry = { id: newId(), court: court, sa: sa, sb: sb, at: Date.now() };
      list.push(entry);
      await store.set(rKey(code), list);
      return reply(200, { ok: true, entry: entry });
    }

    if (body.action === 'resolve-result') {
      const session = await store.get(sKey(code));
      if (!session || !TOKEN_RE.test(token) || token !== session.token) return reply(403, { error: 'Not the host.' });
      const list = (await store.get(rKey(code))) || [];
      await store.set(rKey(code), list.filter((r) => r.id !== String(body.id || '')));
      return reply(200, { ok: true });
    }

    if (body.action === 'resolve') {
      const session = await store.get(sKey(code));
      if (!session || !TOKEN_RE.test(token) || token !== session.token) return reply(403, { error: 'Not the host.' });
      const list = (await store.get(cKey(code))) || [];
      await store.set(cKey(code), list.filter((r) => r.id !== String(body.id || '')));
      return reply(200, { ok: true });
    }

    return reply(400, { error: 'Unknown action.' });
  };
}

// Real storage: Netlify Blobs. Loaded lazily so tests can run without it.
// connectLambda(event) must run on every request so the function knows which site's store to use.
function blobsStore() {
  const { getStore } = require('@netlify/blobs');
  // Strong consistency: a check-in or score is visible to the host straight away,
  // not up to a minute later as with the default eventual setting.
  const store = getStore({ name: 'courtq', consistency: 'strong' });
  return {
    get: (key) => store.get(key, { type: 'json' }),
    set: (key, value) => store.setJSON(key, value),
    delete: (key) => store.delete(key)
  };
}

// Never let an exception turn into a bare 502: return the message so the host can show it.
function safely(inner) {
  return async function (event) {
    try {
      return await inner(event);
    } catch (e) {
      console.error('courtq function error:', e && e.stack ? e.stack : e);
      return reply(500, { error: 'Server error: ' + (e && e.message ? e.message : String(e)) });
    }
  };
}

exports.createHandler = createHandler;
exports.handler = safely(async function (event, context) {
  const { connectLambda } = require('@netlify/blobs');
  connectLambda(event);
  return createHandler(blobsStore)(event, context);
});
