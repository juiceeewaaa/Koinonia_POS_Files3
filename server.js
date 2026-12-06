require('dotenv').config();
const path = require('path');
const express = require('express');
const { MongoClient } = require('mongodb');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'public')));

let col;
async function initDb() {
  const client = new MongoClient(process.env.MONGODB_URI);
  await client.connect();
  const db = client.db(process.env.DB_NAME);
  col = db.collection('state');
  await col.createIndex({ key: 1 }, { unique: true });
  console.log('Mongo connected to', process.env.DB_NAME);
  queueApply();
}

const KEYS = new Set(['pos', 'cost']);
const keyGuard = (req, res, next) =>
  KEYS.has(req.params.key) ? next() : res.status(404).json({ error: 'unknown key' });


/* ================= INVENTORY (server-side deduction) =================
   Stored in the same "state" collection as { key:'inv', data:{ on:{ingId:qty}, applied:{orderTs:'s'|'v'}, log:[] } }
   Reads recipes from the 'cost' doc (C.rec["m1|16oz"].lines = [{i,q}]) and sales from the 'pos' doc. */
const SHOT_G = +(process.env.SHOT_G || 18);   // grams of espresso beans per extra shot
const dayKey = () => new Date(Date.now() + 288e5).toISOString().slice(0, 10);
const incFor = (i, d, reason) => { const o = { ['data.on.' + i]: +d }; if (/^waste/.test(reason || '') && d < 0) o['data.wasteDay.' + dayKey() + '.' + i] = -d; return o; };
let applyChain = Promise.resolve();
const queueApply = () => (applyChain = applyChain.then(applySales).catch(e => console.error('applySales', e)));

async function applySales() {
  const [posD, costD, invD] = await Promise.all(['pos', 'cost', 'inv'].map(k => col.findOne({ key: k })));
  const pos = posD && posD.data, cost = costD && costD.data;
  if (!pos || !cost) return;
  const applied = (invD && invD.data && invD.data.applied) || {};
  const espresso = (cost.ing || []).find(x => /espresso|coffee bean/i.test(x.n));
  const inc = {}, set = {}, log = [];
  for (const o of pos.orders || []) {
    const id = String(o.ts), was = applied[id], want = o.v ? 'v' : 's';
    if (was === want) continue;
    if (!was && want === 'v') { set['data.applied.' + id] = 'v'; continue; }   // voided before it was ever deducted
    const sg = want === 's' ? 1 : -1, day = new Date(o.ts + 288e5).toISOString().slice(0, 10);   // +8h = Philippine date
    const use = (i, q) => { inc['data.on.' + i] = (inc['data.on.' + i] || 0) - sg * q; inc['data.useDay.' + day + '.' + i] = (inc['data.useDay.' + day + '.' + i] || 0) + sg * q; };
    for (const it of o.items || []) {
      const r = it.id && cost.rec && cost.rec[it.id + '|' + it.z];
      if (!r) continue;                                                        // no recipe yet: skip
      for (const l of r.lines) use(l.i, (+l.q || 0) * it.q);
      if (it.x && espresso) use(espresso.id, SHOT_G * it.q);
    }
    set['data.applied.' + id] = want;
    log.push({ t: Date.now(), type: want === 's' ? 'sale' : 'void', ref: '#' + o.no });
  }
  if (!Object.keys(set).length) return;
  const upd = { $set: { ...set, updatedAt: new Date() } };
  if (Object.keys(inc).length) upd.$inc = inc;
  if (log.length) upd.$push = { 'data.log': { $each: log, $slice: -500 } };
  await col.updateOne({ key: 'inv' }, upd, { upsert: true });
}

app.get('/api/health', (req, res) => res.json({ ok: true, at: new Date() }));

app.get('/api/inv', async (req, res) => {
  try {
    const d = await col.findOne({ key: 'inv' });
    const x = (d && d.data) || {};
    const { applied, log, ...rest } = x;   // 'applied' stays private
    res.json({ on: {}, ...rest, log: (log || []).slice(-100).reverse() });
  } catch (e) { console.error(e); res.status(500).json({ error: 'db error' }); }
});

// body: { i:ingredientId, delta:+/-number, reason:'received'|'waste:spill'|..., by:'name' }
app.post('/api/inv/adjust', async (req, res) => {
  try {
    const { i, delta, reason, by } = req.body || {};
    if (!i || !/^[\w-]+$/.test(i) || !Number.isFinite(+delta)) return res.status(400).json({ error: 'bad input' });
    await col.updateOne({ key: 'inv' }, {
      $inc: incFor(i, +delta, reason),
      $push: { 'data.log': { $each: [{ t: Date.now(), type: 'adjust', i, delta: +delta, reason: String(reason || ''), by: String(by || '') }], $slice: -500 } }
    }, { upsert: true });
    res.sendStatus(204);
  } catch (e) { console.error(e); res.status(500).json({ error: 'db error' }); }
});

// body: { i, qty, by }  -> physical count: sets on-hand and logs the variance
app.post('/api/inv/count', async (req, res) => {
  try {
    const { i, qty, by } = req.body || {};
    if (!i || !/^[\w-]+$/.test(i) || !Number.isFinite(+qty)) return res.status(400).json({ error: 'bad input' });
    const d = await col.findOne({ key: 'inv' });
    const before = +(((d && d.data && d.data.on) || {})[i] || 0);
    await col.updateOne({ key: 'inv' }, {
      $set: { ['data.on.' + i]: +qty },
      $inc: { ['data.varDay.' + dayKey() + '.' + i]: +qty - before },
      $push: { 'data.log': { $each: [{ t: Date.now(), type: 'count', i, delta: +qty - before, reason: 'count', by: String(by || '') }], $slice: -500 } }
    }, { upsert: true });
    res.sendStatus(204);
  } catch (e) { console.error(e); res.status(500).json({ error: 'db error' }); }
});

// Receive stock: { i, qty, price(total paid, optional), exp('YYYY-MM-DD', optional), by }
app.post('/api/inv/receive', async (req, res) => {
  try {
    const { i, qty, price, exp, by } = req.body || {};
    if (!i || !/^[\w-]+$/.test(i) || !(+qty > 0)) return res.status(400).json({ error: 'bad input' });
    const set = {};
    if (+price > 0) set['data.prices.' + i] = { unit: +price / +qty, t: Date.now() };
    if (exp && /^\d{4}-\d\d-\d\d$/.test(exp)) set['data.exp.' + i] = exp;
    const u = { $inc: { ['data.on.' + i]: +qty }, $push: { 'data.log': { $each: [{ t: Date.now(), type: 'adjust', i, delta: +qty, reason: 'received' + (+price > 0 ? ' P' + price : ''), by: String(by || '') }], $slice: -500 } } };
    if (Object.keys(set).length) u.$set = set;
    await col.updateOne({ key: 'inv' }, u, { upsert: true });
    res.sendStatus(204);
  } catch (e) { console.error(e); res.status(500).json({ error: 'db error' }); }
});

// Order-up-to levels: { i, target, reorder }
app.post('/api/inv/meta', async (req, res) => {
  try {
    const { i, target, reorder } = req.body || {};
    if (!i || !/^[\w-]+$/.test(i) || !(+target >= 0) || !(+reorder >= 0)) return res.status(400).json({ error: 'bad input' });
    await col.updateOne({ key: 'inv' }, { $set: { ['data.meta.' + i]: { target: +target, reorder: +reorder } } }, { upsert: true });
    res.sendStatus(204);
  } catch (e) { console.error(e); res.status(500).json({ error: 'db error' }); }
});

// Manual "Sold out": { id:'m12', on:true|false }
app.post('/api/inv/soldout', async (req, res) => {
  try {
    const { id, on } = req.body || {};
    if (!id || !/^[\w-]+$/.test(id)) return res.status(400).json({ error: 'bad input' });
    await col.updateOne({ key: 'inv' }, on ? { $set: { ['data.soldOut.' + id]: true } } : { $unset: { ['data.soldOut.' + id]: '' } }, { upsert: true });
    res.sendStatus(204);
  } catch (e) { console.error(e); res.status(500).json({ error: 'db error' }); }
});

app.get('/api/:key', keyGuard, async (req, res) => {
  try {
    const doc = await col.findOne({ key: req.params.key });
    res.type('application/json').send(doc ? JSON.stringify(doc.data) : 'null');
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'db error' });
  }
});

app.put('/api/:key', keyGuard, async (req, res) => {
  try {
    if (req.body === undefined) return res.status(400).json({ error: 'no body' });
    await col.updateOne(
      { key: req.params.key },
      { $set: { key: req.params.key, data: req.body, updatedAt: new Date() } },
      { upsert: true }
    );
    res.sendStatus(204);
    if (req.params.key === 'pos') queueApply();   // deduct stock for new/voided sales
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'db error' });
  }
});

initDb()
  .then(() => app.listen(PORT, () => console.log(`Server: http://localhost:${PORT}`)))
  .catch(err => { console.error('DB init failed:', err); process.exit(1); });