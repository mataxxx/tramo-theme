// Inventario del local (panel → Inventario).
// Se guarda en el mismo KV de pedidos (ORDERS):
//   inv:index      -> [{ id, name, person }]  (orden de las listas)
//   inv:l:<id>     -> { id, name, person, items: [{ id, n, p, q, u, c, v, i, t, by }] }
//   inv:ver        -> marca de tiempo del último cambio (para refrescar las pantallas abiertas)
// Campos de cada línea: n producto, p presentación, q cantidad, u unidad, c costo, v precio de venta, i % IVA
import SEED from './inv-seed.js';
import SEED2 from './inv-seed2.js';

const UNITS = ['kg', 'g', 'lb', 'unidad', 'paquete', 'caja', 'saco', 'frasco', 'L', 'ml'];
const IVAS = [0, 1, 2, 4, 13];
const MAX_ITEMS = 600;

function cl(s, max) { return String(s == null ? '' : s).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max || 120); }
function num(x) {
  if (x === null || x === undefined || x === '') return null;
  const n = parseFloat(String(x).replace(/\s/g, '').replace(',', '.'));
  return isFinite(n) ? Math.round(n * 1000) / 1000 : null;
}
function rid(p) { const b = new Uint8Array(6); crypto.getRandomValues(b); return p + Array.from(b, (x) => x.toString(36).padStart(2, '0')).join('').slice(0, 9); }
function cleanItem(it, prev) {
  const o = Object.assign({}, prev || {});
  if (!o.id) o.id = rid('i');
  if ('n' in it) o.n = cl(it.n, 120);
  if ('p' in it) o.p = cl(it.p, 60);
  if ('q' in it) o.q = num(it.q);
  if ('u' in it) o.u = UNITS.includes(it.u) ? it.u : 'kg';
  if ('c' in it) o.c = num(it.c);
  if ('v' in it) o.v = num(it.v);
  if ('i' in it) { const v = num(it.i); o.i = v === null ? null : (IVAS.includes(v) ? v : null); }
  if (!o.u) o.u = 'kg';
  return o;
}

async function put(env, key, val) {
  // KV acepta una escritura por segundo en la misma clave: si dos personas guardan juntas, se reintenta
  for (let k = 0; k < 4; k++) {
    try { await env.ORDERS.put(key, JSON.stringify(val)); return; }
    catch (e) { if (k === 3) throw e; await new Promise((r) => setTimeout(r, 450 * (k + 1))); }
  }
}
async function getIndex(env) {
  let idx = await env.ORDERS.get('inv:index', 'json');
  if (!idx) {
    idx = [];
    for (const L of SEED) {
      await put(env, 'inv:l:' + L.id, { id: L.id, name: L.name, person: L.person || '', items: L.items.map((x) => Object.assign({}, x)) });
      idx.push({ id: L.id, name: L.name, person: L.person || '' });
    }
    await put(env, 'inv:index', idx);
  }
  if (!(await env.ORDERS.get('inv:seed2'))) idx = await addSeed2(env, idx);
  return idx;
}
// Agrega una sola vez los productos de la libreta, en la lista que corresponde (o la crea si la borraron).
// No repite productos que ya están en alguna lista (mismo nombre y presentación).
async function addSeed2(env, idx) {
  await env.ORDERS.put('inv:seed2', String(Date.now()));
  const key = (n, p) => (String(n) + '|' + String(p || '')).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
  const lists = (await Promise.all(idx.map((x) => getList(env, x.id)))).filter(Boolean);
  const have = new Set(); lists.forEach((L) => L.items.forEach((it) => have.add(key(it.n, it.p))));
  const touched = new Set(); let n = 0;
  for (const s of SEED2) {
    if (have.has(key(s.n, s.p))) continue;
    have.add(key(s.n, s.p));
    let L = lists.find((x) => x.name === s.l);
    if (!L) { L = { id: rid('L'), name: s.l, person: '', items: [] }; lists.push(L); idx.push({ id: L.id, name: L.name, person: '' }); }
    L.items.push({ id: rid('i'), n: s.n, p: s.p || '', q: null, u: s.u || 'kg', c: null, v: null, i: null });
    touched.add(L.id); n++;
  }
  for (const L of lists) if (touched.has(L.id)) await put(env, 'inv:l:' + L.id, L);
  await put(env, 'inv:index', idx);
  if (n) await touch(env);
  return idx;
}
async function getList(env, id) { return await env.ORDERS.get('inv:l:' + id, 'json'); }
async function touch(env) { await env.ORDERS.put('inv:ver', String(Date.now())); }

export async function handleInventory(request, url, env, p, who) {
  if (p === '/panel/api/inv/ver') return J({ ver: (await env.ORDERS.get('inv:ver')) || '0' });
  if (p === '/panel/api/inv' && request.method === 'GET') {
    const idx = await getIndex(env);
    const lists = (await Promise.all(idx.map((x) => getList(env, x.id)))).filter(Boolean);
    return J({ lists, units: UNITS, ivas: IVAS, ver: (await env.ORDERS.get('inv:ver')) || '0' });
  }
  if (p !== '/panel/api/inv' || request.method !== 'POST') return J({ error: 'no encontrado' }, 404);
  let b; try { b = await request.json(); } catch (e) { return J({ error: 'datos inválidos' }, 400); }
  const op = b.op, by = cl(b.by || who || '', 40), now = Date.now();
  const idx = await getIndex(env);
  const changed = [];
  const saveList = async (L) => { L.updated = now; await put(env, 'inv:l:' + L.id, L); changed.push(L); };
  const saveIdx = async () => { await put(env, 'inv:index', idx); };
  const need = async (id) => { const L = await getList(env, id); if (!L) throw new Error('Esa lista ya no existe'); return L; };
  const pick = (L, ids) => { const set = new Set((ids || []).map(String)); return L.items.filter((x) => set.has(x.id)); };
  try {
    if (op === 'addList' || op === 'split') {
      const name = cl(b.name, 60) || 'Lista nueva';
      const L = { id: rid('L'), name, person: cl(b.person, 40), items: [] };
      if (op === 'split') {
        const src = await need(b.list);
        const moving = pick(src, b.ids);
        if (!moving.length) return J({ error: 'No hay productos seleccionados' }, 400);
        const set = new Set(moving.map((x) => x.id));
        src.items = src.items.filter((x) => !set.has(x.id));
        L.items = moving;
        await saveList(src);
      }
      await saveList(L);
      const at = idx.findIndex((x) => x.id === b.list);
      idx.splice(at >= 0 ? at + 1 : idx.length, 0, { id: L.id, name: L.name, person: L.person });
      await saveIdx();
    } else if (op === 'editList') {
      const L = await need(b.list);
      if ('name' in b) L.name = cl(b.name, 60) || L.name;
      if ('person' in b) L.person = cl(b.person, 40);
      await saveList(L);
      const e = idx.find((x) => x.id === L.id); if (e) { e.name = L.name; e.person = L.person; }
      await saveIdx();
    } else if (op === 'delList') {
      const L = await getList(env, b.list);
      if (L && L.items.length && !b.force) return J({ error: 'La lista todavía tiene productos' }, 400);
      await env.ORDERS.delete('inv:l:' + b.list);
      const at = idx.findIndex((x) => x.id === b.list); if (at >= 0) idx.splice(at, 1);
      await saveIdx();
    } else if (op === 'moveList') {
      const at = idx.findIndex((x) => x.id === b.list), to = at + (b.dir < 0 ? -1 : 1);
      if (at >= 0 && to >= 0 && to < idx.length) { const [x] = idx.splice(at, 1); idx.splice(to, 0, x); await saveIdx(); }
    } else if (op === 'addItem') {
      const L = await need(b.list);
      if (L.items.length >= MAX_ITEMS) return J({ error: 'La lista está llena' }, 400);
      const it = cleanItem(b.item || {}); it.t = now; it.by = by;
      if (!it.n) return J({ error: 'Falta el nombre del producto' }, 400);
      L.items.push(it);
      await saveList(L);
    } else if (op === 'editItem') {
      const L = await need(b.list);
      const at = L.items.findIndex((x) => x.id === b.id);
      if (at < 0) return J({ error: 'Ese producto ya no está en la lista' }, 404);
      const f = {}; ['n', 'p', 'q', 'u', 'c', 'v', 'i'].forEach((k) => { if (b.f && k in b.f) f[k] = b.f[k]; });
      L.items[at] = cleanItem(f, L.items[at]); L.items[at].t = now; L.items[at].by = by;
      await saveList(L);
    } else if (op === 'setMany') {
      // Cambiar unidad o IVA a varias líneas de una vez
      const L = await need(b.list);
      const set = new Set((b.ids || []).map(String));
      const f = {}; ['u', 'i'].forEach((k) => { if (b.f && k in b.f) f[k] = b.f[k]; });
      L.items = L.items.map((x) => (set.has(x.id) ? Object.assign(cleanItem(f, x), { t: now, by }) : x));
      await saveList(L);
    } else if (op === 'delItems') {
      const L = await need(b.list);
      const set = new Set((b.ids || []).map(String));
      L.items = L.items.filter((x) => !set.has(x.id));
      await saveList(L);
    } else if (op === 'moveItems') {
      if (b.list === b.to) return J({ ok: true, lists: [] });
      const src = await need(b.list), dst = await need(b.to);
      const moving = pick(src, b.ids);
      const set = new Set(moving.map((x) => x.id));
      src.items = src.items.filter((x) => !set.has(x.id));
      dst.items = dst.items.concat(moving);
      await saveList(src); await saveList(dst);
    } else {
      return J({ error: 'acción desconocida' }, 400);
    }
  } catch (e) {
    return J({ error: String(e && e.message || e) }, 409);
  }
  await touch(env);
  return J({ ok: true, lists: changed, index: idx });
}

function J(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
}
