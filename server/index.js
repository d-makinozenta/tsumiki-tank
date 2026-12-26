// つみきタンクのランキング。依存なし。記録は DATA_DIR/ranking.json に残す
'use strict';
const http = require('http'), fs = require('fs'), path = require('path'), { createHash } = require('crypto');
const PORT = +process.env.PORT || 8787, FILE = path.join(process.env.DATA_DIR || path.join(__dirname, 'data'), 'ranking.json');
const STAGES = 20, TOP = 50, MAX_PLAYERS = 20000, MAX_TEAMS = 20000, POSTS_PER_MIN = +process.env.POSTS_PER_MIN || 60;

const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
let db = { players: {}, solo: {}, coop: {} };
fs.mkdirSync(path.dirname(FILE), { recursive: true });
// 壊れたファイルは上書きせず、ここで止まる
try { db = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }

let timer = null;
const sorted = {};
function save() { clearTimeout(timer); timer = null; fs.writeFileSync(FILE + '.tmp', JSON.stringify(db)); fs.renameSync(FILE + '.tmp', FILE); }
function changed() { delete sorted.solo; delete sorted.coop; timer = timer || setTimeout(() => { timer = null; try { save(); } catch (e) { console.error('保存できませんでした', e.message); changed(); } }, 300); }
for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => { if (timer) save(); process.exit(0); });

const cleanName = v => typeof v === 'string' ? Array.from(v.slice(0, 200).normalize('NFC').replace(/[\p{C}\p{Z}]+/gu, ' ').trim()).slice(0, 6).join('').trim() : '';
// 端末の秘密の番号は保存せず、ハッシュだけを公開の番号として使う
const keyOf = id => typeof id === 'string' && /^[0-9a-f]{32}$/.test(id) ? createHash('sha256').update(id).digest('hex').slice(0, 16) : null;
const isKey = k => typeof k === 'string' && /^[0-9a-f]{16}$/.test(k);

// 進んだ面が多い順。同じなら先に着いた方が上
const list = mode => sorted[mode] = sorted[mode] || Object.entries(db[mode]).map(([id, r]) => ({ id, ks: id.split('+'), s: r.s, at: r.at })).sort((a, b) => b.s - a.s || a.at - b.at);
// 前に登録された長い名前も、出すときに6文字へそろえる
const nameOf = k => has(db.players, k) ? cleanName(db.players[k].n) : 'ゲスト';
function ranking(mode, k) {
  const l = list(mode), row = (r, i) => ({ rank: i + 1, names: r.ks.map(nameOf), s: r.s, me: !!k && r.ks.includes(k) });
  const i = k ? l.findIndex(r => r.ks.includes(k)) : -1;
  return { rows: l.slice(0, TOP).map(row), total: l.length, me: i < 0 ? null : row(l[i], i) };
}

function setName(b) {
  const k = keyOf(b.id), n = cleanName(b.name);
  if (!k || !n) return [400, { error: 'invalid' }];
  const now = has(db.players, k);
  if (!now && Object.keys(db.players).length >= MAX_PLAYERS) return [503, { error: 'full' }];
  if (!now || db.players[k].n !== n) { db.players[k] = { n, at: now ? db.players[k].at : Date.now() }; changed(); }
  return [200, { k, name: n }];
}
function setScore(b) {
  const k = keyOf(b.id), s = b.stage, mode = b.mode;
  if (!k || !Number.isInteger(s) || s < 1 || s > STAGES || !['solo', 'coop'].includes(mode)) return [400, { error: 'invalid' }];
  if (!has(db.players, k)) return [409, { error: 'no_name' }];
  let id = k;
  if (mode === 'coop') { const m = isKey(b.mate) && b.mate !== k && has(db.players, b.mate) ? b.mate : 'guest'; id = m === 'guest' ? k + '+guest' : [k, m].sort().join('+'); }
  const t = db[mode];
  if (!has(t, id) && Object.keys(t).length >= MAX_TEAMS) return [503, { error: 'full' }];
  if (!has(t, id) || t[id].s < s) { t[id] = { s, at: Date.now() }; changed(); }
  const l = list(mode), i = l.findIndex(r => r.id === id);
  return [200, { rank: i + 1, total: l.length, best: l[i].s }];
}

const hits = new Map();
setInterval(() => hits.clear(), 60000).unref();
http.createServer((req, res) => {
  const send = (code, o) => { if (res.headersSent) return; res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); res.end(JSON.stringify(o)); };
  const u = new URL(req.url, 'http://x');
  if (req.method === 'GET' && u.pathname === '/api/ranking') {
    const mode = u.searchParams.get('mode') === 'coop' ? 'coop' : 'solo', k = u.searchParams.get('k');
    return send(200, ranking(mode, isKey(k) ? k : null));
  }
  const act = req.method === 'POST' && { '/api/name': setName, '/api/score': setScore }[u.pathname];
  if (!act) return send(404, { error: 'not_found' });
  // JSON だけを受けるので、よそのサイトのフォームからは送れない
  if (!/^application\/json\b/.test(req.headers['content-type'] || '')) return send(415, { error: 'json_only' });
  const ip = req.headers['x-real-ip'] || req.socket.remoteAddress, n = (hits.get(ip) || 0) + 1; hits.set(ip, n);
  if (n > POSTS_PER_MIN) return send(429, { error: 'slow_down' });
  let body = '';
  req.setEncoding('utf8');
  req.on('data', d => { body += d; if (body.length > 1024) { send(413, { error: 'too_big' }); req.destroy(); } });
  req.on('end', () => { let b; try { b = JSON.parse(body); } catch { return send(400, { error: 'invalid' }); } if (!b || typeof b !== 'object') return send(400, { error: 'invalid' }); send(...act(b)); });
}).listen(PORT, process.env.HOST || '0.0.0.0', () => console.log('ranking: ' + PORT));
