// Parte social: perfil, amigos, presencia (punto verde) y «toques» (corazones). Misma lógica que la app de Android:
// habla con Firebase por su API REST (sin SDK). Las claves no son secretas; la seguridad la ponen las reglas de `firestore.rules`.

import { h, icon, toast, confirmDialog, modal, uid, poller, promptDialog } from './ui.js';
import { studying, studyLog, setStudyRemote } from './pomodoro.js';
import { openWordle } from './wordle.js';
import { openWordleVs } from './wordlevs.js';
import { openFleet } from './fleet.js';
import { openChess } from './chess.js';
import { openEvapoly, polyIcon } from './evapoly.js';

const PROJECT = 'evability-a4c4d';
const API_KEY = 'AIzaSyD1LmNMAePR63FPvCldLWPXQl4JvmnFars';
const DB = `projects/${PROJECT}/databases/(default)/documents`;
const DOCS = `https://firestore.googleapis.com/v1/${DB}`;
const AUTH = 'https://identitytoolkit.googleapis.com/v1/accounts';
export const COOLDOWN_MS = 15 * 60000, ONLINE_MS = 90000;
const SKEY = 'ev.social';

let session = (() => { try { return JSON.parse(localStorage.getItem(SKEY) || 'null'); } catch { return null; } })();
const saveSession = (s) => { session = s; if (s) localStorage.setItem(SKEY, JSON.stringify(s)); else localStorage.removeItem(SKEY); };
export const currentUser = () => session;
export const cleanName = (raw) => raw.trim().toLowerCase().replace(/[^a-z0-9_]/g, '');

// ───────── red ─────────

function explain(code, text) {
  let msg = ''; try { msg = JSON.parse(text).error.message || ''; } catch { /* sin cuerpo */ }
  if (msg.startsWith('EMAIL_EXISTS')) return 'Ya hay una cuenta con ese correo';
  if (msg.startsWith('INVALID_EMAIL')) return 'El correo no es válido';
  if (/^(INVALID_LOGIN_CREDENTIALS|EMAIL_NOT_FOUND|INVALID_PASSWORD)/.test(msg)) return 'Usuario o contraseña incorrectos';
  if (msg.startsWith('WEAK_PASSWORD')) return 'La contraseña debe tener al menos 6 caracteres';
  if (msg.startsWith('OPERATION_NOT_ALLOWED')) return 'Falta activar «Correo/contraseña» en Firebase → Authentication';
  if (msg.startsWith('TOO_MANY_ATTEMPTS')) return 'Demasiados intentos. Espera un poco y vuelve a probar';
  if (code === 409 || msg.includes('ALREADY_EXISTS')) return 'Ya existe';
  if (code === 403 || msg.includes('PERMISSION_DENIED')) return 'Sin permiso (¿has publicado las reglas de Firestore?)';
  if (code === 404) return 'Falta crear la base de datos Firestore en Firebase';
  if (code === 429) return 'Se ha agotado la cuota gratuita de hoy. Inténtalo mañana';
  return `Error del servidor (${code})`;
}

async function postText(url, body, { contentType = 'application/json', token } = {}) {
  let res;
  try {
    res = await fetch(url, { method: 'POST', headers: { 'Content-Type': contentType, ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body });
  } catch { throw new Error('Sin conexión a internet'); }
  const text = await res.text();
  if (!res.ok) throw new Error(explain(res.status, text));
  return text;
}
const post = async (url, obj, token) => JSON.parse(await postText(url, JSON.stringify(obj), { token }));

let refreshing = null;
async function live() {
  if (!session) throw new Error('Inicia sesión primero');
  if (session.expiresAt - 60000 < Date.now()) {
    refreshing ||= (async () => {
      const r = JSON.parse(await postText(`https://securetoken.googleapis.com/v1/token?key=${API_KEY}`,
        'grant_type=refresh_token&refresh_token=' + encodeURIComponent(session.refreshToken), { contentType: 'application/x-www-form-urlencoded' }));
      saveSession({ ...session, idToken: r.id_token, refreshToken: r.refresh_token, expiresAt: Date.now() + Number(r.expires_in) * 1000 });
    })().finally(() => { refreshing = null; });
    await refreshing;
  }
  return session;
}

// ───────── Firestore (todo con POST: commit, batchGet y runQuery) ─────────

const str = (v) => ({ stringValue: v });
const strs = (v) => ({ arrayValue: { values: v.map(str) } });
const write = (path, fields, { serverTime, mustNotExist } = {}) => ({
  update: { name: `${DB}/${path}`, fields },
  ...(serverTime ? { updateTransforms: [{ fieldPath: serverTime, setToServerValue: 'REQUEST_TIME' }] } : {}),
  ...(mustNotExist ? { currentDocument: { exists: false } } : {}),
});
const del = (path) => ({ delete: `${DB}/${path}` });
const commit = async (...writes) => { await post(`${DOCS}:commit`, { writes }, (await live()).idToken); };

const idOf = (name) => name.split('/').pop();
const text = (d, k) => d?.fields?.[k]?.stringValue || '';
const list = (d, k) => (d?.fields?.[k]?.arrayValue?.values || []).map((v) => v.stringValue);
const time = (d, k) => { const t = d?.fields?.[k]?.timestampValue; return t ? Date.parse(t) : 0; };

let serverSkew = 0; // milisegundos de diferencia entre el reloj del servidor y el de este dispositivo
const serverNow = () => Date.now() + serverSkew;
async function getAll(collection, ids) {
  if (!ids.length) return {};
  const arr = JSON.parse(await postText(`${DOCS}:batchGet`, JSON.stringify({ documents: ids.map((i) => `${DB}/${collection}/${i}`) }), { token: (await live()).idToken }));
  if (arr[0]?.readTime) serverSkew = Date.parse(arr[0].readTime) - Date.now();
  const out = {};
  for (const r of arr) if (r.found) out[idOf(r.found.name)] = r.found;
  return out;
}
const filter = (field, op, value) => ({ fieldFilter: { field: { fieldPath: field }, op, value } });
async function query(collection, where, limit = 50) {
  const arr = JSON.parse(await postText(`${DOCS}:runQuery`, JSON.stringify({ structuredQuery: { from: [{ collectionId: collection }], where, limit } }), { token: (await live()).idToken }));
  return arr.filter((r) => r.document).map((r) => r.document);
}
const profile = (uid, d) => ({ uid, username: text(d, 'username') || '?', photo: text(d, 'photo') });

// ───────── acceso ─────────
// Amigos es privado: al crear la cuenta se manda una solicitud (pending/{uid}) y hasta que el administrador la aprueba (approved/{uid})
// no se entra. Quien manda de verdad son las reglas de Firestore; esto solo decide qué pantalla enseñar.

/** ¿Está aprobada la cuenta? (lo último que se supo, así también vale sin conexión) */
const hasAccess = () => session?.access === 'approved';
const isAdmin = () => hasAccess() && session.admin === true;
/** Solicitudes de acceso que esperan al administrador (encienden el punto de la cabecera). */
let accessRequests = 0;
const denied = (e) => (e.message || '').startsWith('Sin permiso');

/** Pregunta si la cuenta está aprobada y, si nunca lo ha pedido, manda la solicitud. Devuelve 'approved', 'pending' o 'rejected'. */
async function checkAccess() {
  const me = (await live()).uid;
  const done = (access, admin = false) => {
    if (session?.uid === me && (session.access !== access || !!session.admin !== admin)) saveSession({ ...session, access, admin });
    return access;
  };
  let mine;
  try { mine = (await getAll('approved', [me]))[me]; }
  catch (e) { if (denied(e)) return done('approved'); throw e; } // las reglas con control de acceso aún no están publicadas
  if (mine) return done('approved', mine.fields?.admin?.booleanValue === true);
  const req = (await getAll('pending', [me]))[me];
  if (req) return done(text(req, 'status') === 'rejected' ? 'rejected' : 'pending');
  const name = profile(me, (await getAll('users', [me]))[me]).username; // el de la nube: puede haberse cambiado en otro dispositivo
  try { await commit(write(`pending/${me}`, { username: str(name), status: str('pending') }, { serverTime: 'at', mustNotExist: true })); }
  catch (e) { if (!denied(e) && e.message !== 'Ya existe') throw e; } // la acaba de mandar o de aprobar otro dispositivo: se verá en la próxima consulta
  return done('pending');
}

/** Solo administrador: solicitudes y cuentas aprobadas, con su nombre actual. */
async function accessLists() {
  const [reqs, oks] = await Promise.all([query('pending', undefined, 200), query('approved', undefined, 200)]);
  const names = await getAll('users', [...reqs, ...oks].map((d) => idOf(d.name)));
  const row = (d) => { const u = idOf(d.name), p = profile(u, names[u]); return { ...p, username: names[u] ? p.username : text(d, 'username') || '?', rejected: text(d, 'status') === 'rejected' }; };
  const byName = (a, b) => a.username.localeCompare(b.username);
  const requests = reqs.map(row).sort((a, b) => a.rejected - b.rejected || byName(a, b));
  accessRequests = requests.filter((r) => !r.rejected).length;
  paintBadge();
  return { requests, members: oks.map(row).filter((m) => m.uid !== session?.uid).sort(byName) };
}
const approveAccess = (p) => commit(write(`approved/${p.uid}`, { username: str(p.username) }, { serverTime: 'at' }), del(`pending/${p.uid}`));
const rejectAccess = (p) => commit(write(`pending/${p.uid}`, { username: str(p.username), status: str('rejected') }, { serverTime: 'at' }));
const revokeAccess = (p) => commit(del(`approved/${p.uid}`), write(`pending/${p.uid}`, { username: str(p.username), status: str('rejected') }, { serverTime: 'at' }));
async function checkAccessRequests() {
  accessRequests = isAdmin() ? (await query('pending', filter('status', 'EQUAL', str('pending')))).length : 0;
  paintBadge();
}

// ───────── cuenta ─────────

async function enter(endpoint, email, pass, username) {
  const r = await post(`${AUTH}:${endpoint}?key=${API_KEY}`, { email, password: pass, returnSecureToken: true });
  return { uid: r.localId, username, idToken: r.idToken, refreshToken: r.refreshToken, expiresAt: Date.now() + Number(r.expiresIn) * 1000 };
}

function cleanEmail(raw) {
  const e = raw.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) throw new Error('Escribe un correo válido');
  return e;
}

/** El correo solo sirve para entrar y recuperar la contraseña; vive en Firebase Auth y nadie más lo ve. */
export async function signUp(rawEmail, rawName, pass) {
  const email = cleanEmail(rawEmail), name = cleanName(rawName);
  if (name.length < 3 || name.length > 16) throw new Error('El nombre de usuario debe tener entre 3 y 16 letras, números o _');
  if (pass.length < 6) throw new Error('La contraseña debe tener al menos 6 caracteres');
  const s = await enter('signUp', email, pass, name);
  saveSession(s);
  try {
    await commit(write(`usernames/${name}`, { uid: str(s.uid) }, { mustNotExist: true }));
    await commit(write(`users/${s.uid}`, { username: str(name), photo: str('') }));
  } catch (e) {
    try { await post(`${AUTH}:delete?key=${API_KEY}`, { idToken: s.idToken }); } catch { /* ya no importa */ }
    saveSession(null);
    throw e.message === 'Ya existe' ? new Error('Ese nombre de usuario ya está cogido') : e;
  }
}

export async function signIn(rawEmail, pass) {
  if (!rawEmail.trim() || !pass) throw new Error('Escribe tu correo y contraseña');
  const s = await enter('signInWithPassword', cleanEmail(rawEmail), pass, '');
  saveSession(s);
  try { saveSession({ ...s, username: profile(s.uid, (await getAll('users', [s.uid]))[s.uid]).username }); }
  catch (e) { saveSession(null); throw e; }
  lastShownPoke = -1;
}

/** Firebase manda un correo con un enlace para elegir una contraseña nueva. */
export async function resetPassword(rawEmail) {
  const email = cleanEmail(rawEmail);
  try { await post(`${AUTH}:sendOobCode?key=${API_KEY}`, { requestType: 'PASSWORD_RESET', email }); }
  catch (e) { throw e.message === 'Usuario o contraseña incorrectos' ? new Error('No hay ninguna cuenta con ese correo') : e; }
}

export function signOut() { saveSession(null); lastShownPoke = -1; unread.clear(); friendUidsCache = []; pending = 0; accessRequests = 0; setStudyRemote({}); studyPushed.clear(); }

/** Cambia tu nombre de usuario: reserva el nuevo, actualiza tu perfil y libera el antiguo. */
export async function changeUsername(raw) {
  const s = await live(), name = cleanName(raw), old = s.username;
  if (name.length < 3 || name.length > 16) throw new Error('El nombre de usuario debe tener entre 3 y 16 letras, números o _');
  if (name === old) return name;
  try { await commit(write(`usernames/${name}`, { uid: str(s.uid) }, { mustNotExist: true })); }
  catch (e) { throw e.message === 'Ya existe' ? new Error('Ese nombre de usuario ya está cogido') : e; }
  try {
    const photo = text((await getAll('users', [s.uid]))[s.uid], 'photo');
    await commit(write(`users/${s.uid}`, { username: str(name), photo: str(photo) }));
  } catch (e) { try { await commit(del(`usernames/${name}`)); } catch { /* ya no importa */ } throw e; }
  saveSession({ ...session, username: name });
  if (old) { try { await commit(del(`usernames/${old}`)); } catch { /* se queda reservado */ } }
  return name;
}

export async function myProfile() { const s = await live(); return profile(s.uid, (await getAll('users', [s.uid]))[s.uid]); }
/** Guarda la miniatura (la de las listas) y, aparte, la foto en alta resolución para cuando se amplía. */
export async function setPhoto(thumb, full) {
  const s = await live();
  await commit(write(`users/${s.uid}`, { username: str(s.username), photo: str(thumb) }));
  try { await commit(write(`photos/${s.uid}`, { data: str(full) })); fullCache.set(photoKey(s.uid, thumb), full); } catch { /* sin reglas nuevas: se amplía la miniatura */ }
}
const fullCache = new Map();
const photoKey = (uid, thumb) => `${uid}:${thumb.length}:${thumb.slice(-16)}`;
export async function fullPhoto(uid, thumb) {
  const key = photoKey(uid, thumb);
  if (fullCache.has(key)) return fullCache.get(key);
  try {
    // «g:<id>» es la foto de un grupo; si no, la de una persona
    const grupo = typeof uid === 'string' && uid.startsWith('g:');
    const gid = grupo ? uid.slice(2) : uid;
    const data = text((await getAll(grupo ? 'groupPhotos' : 'photos', [gid]))[gid], 'data');
    if (data) { fullCache.set(key, data); return data; }
  } catch { /* sin foto grande */ }
  return null;
}

// ───────── amigos ─────────

export async function search(raw) {
  const q = cleanName(raw);
  if (!q) return [];
  const where = { compositeFilter: { op: 'AND', filters: [filter('username', 'GREATER_THAN_OR_EQUAL', str(q)), filter('username', 'LESS_THAN_OR_EQUAL', str(q + ''))] } };
  const me = (await live()).uid;
  const found = (await query('users', where, 10)).map((d) => profile(idOf(d.name), d)).filter((p) => p.uid !== me);
  // quien todavía no está aprobado no sale en la búsqueda
  const ok = await getAll('approved', found.map((p) => p.uid)).catch(() => null);
  return ok ? found.filter((p) => ok[p.uid]) : found;
}

const groupOf = (d) => ({ id: idOf(d.name), name: text(d, 'name'), desc: text(d, 'desc'), photo: text(d, 'photo'), owner: text(d, 'owner'), members: list(d, 'members'), invited: list(d, 'invited'), lastFrom: text(d, 'lastFrom'), lastAt: time(d, 'lastAt') });

export async function overview() {
  const me = (await live()).uid;
  const friendUids = (await query('friends', filter('members', 'ARRAY_CONTAINS', str(me)))).map((d) => list(d, 'members').find((u) => u !== me));
  const incomingUids = (await query('requests', filter('to', 'EQUAL', str(me)))).map((d) => text(d, 'from'));
  const outgoing = new Set((await query('requests', filter('from', 'EQUAL', str(me)))).map((d) => text(d, 'to')));
  // grupos (si todavía no se han publicado las reglas nuevas, simplemente no salen)
  let groups = [], groupInvites = [];
  try {
    groups = (await query('groups', filter('members', 'ARRAY_CONTAINS', str(me)))).map(groupOf).sort((a, b) => a.name.localeCompare(b.name, 'es'));
    groupInvites = (await query('groups', filter('invited', 'ARRAY_CONTAINS', str(me)))).map(groupOf);
  } catch { /* sin grupos */ }
  const profiles = await getAll('users', [...new Set([...friendUids, ...incomingUids, ...groupInvites.map((g) => g.owner)])]);
  const presence = await getAll('presence', friendUids).catch(() => ({}));
  const pokes = await getAll('pokes', friendUids.map((u) => `${u}_${me}`)).catch(() => ({}));
  pending = incomingUids.length + groupInvites.length;
  for (const k of [...unread.keys()]) if (isGroup(k) && !groups.some((g) => 'g:' + g.id === k)) unread.delete(k);
  for (const g of groups) { const key = 'g:' + g.id; unread.set(key, !!g.lastFrom && g.lastFrom !== me && g.lastAt > chatRead(key)); }
  paintBadge();
  return {
    groups,
    groupInvites: groupInvites.map((g) => ({ ...g, ownerName: profile(g.owner, profiles[g.owner]).username })),
    friends: friendUids.map((u) => ({ profile: profile(u, profiles[u]), lastSeen: time(presence[u], 'lastSeen'), lastPokeAt: time(pokes[`${u}_${me}`], 'at'), studying: presence[u]?.fields?.studying?.booleanValue === true }))
      .sort((a, b) => a.profile.username.localeCompare(b.profile.username)),
    incoming: incomingUids.map((u) => profile(u, profiles[u])),
    outgoing,
  };
}

export async function request(uid) {
  const me = (await live()).uid;
  try { await commit(write(`requests/${me}_${uid}`, { from: str(me), to: str(uid) }, { mustNotExist: true })); }
  catch (e) { throw e.message === 'Ya existe' ? new Error('Ya le enviaste una solicitud') : e; }
}
export async function accept(uid) {
  const me = (await live()).uid, m = [me, uid].sort();
  await commit(write(`friends/${m[0]}_${m[1]}`, { members: strs(m) }, { mustNotExist: true }), del(`requests/${uid}_${me}`));
}
export async function decline(uid) { await commit(del(`requests/${uid}_${(await live()).uid}`)); }
export async function removeFriend(uid) { const m = [(await live()).uid, uid].sort(); await commit(del(`friends/${m[0]}_${m[1]}`)); }

// ───────── grupos ─────────

/** Cambia listas de un documento sin pisar lo que hayan hecho otros a la vez: añade o quita uid de una lista (`op` = appendMissingElements | removeAllFromArray). */
const arrayOps = (path, ops) => ({
  update: { name: `${DB}/${path}`, fields: {} }, updateMask: { fieldPaths: [] }, currentDocument: { exists: true },
  updateTransforms: ops.map(([field, op, uids]) => ({ fieldPath: field, [op]: { values: uids.map(str) } })),
});
export const MAX_GROUP = 10;

/** Crea el grupo con quien lo crea dentro y manda la invitación a los amigos elegidos (hasta 9). */
export async function createGroup({ name, desc, photo, full, invite }) {
  const me = (await live()).uid, id = uid(), n = name.trim().slice(0, 40);
  if (!n) throw new Error('Ponle un nombre al grupo');
  if (invite.length > MAX_GROUP - 1) throw new Error(`Un grupo puede tener hasta ${MAX_GROUP} personas`);
  await commit(write(`groups/${id}`, { owner: str(me), name: str(n), desc: str((desc || '').trim().slice(0, 200)), photo: str(photo || ''), members: strs([me]), invited: strs(invite) }, { serverTime: 'at' }));
  if (photo && full) await saveGroupPhoto(id, photo, full);
  return id;
}
/** La foto grande del grupo va aparte (solo se descarga al ampliarla). Si faltan las reglas nuevas se amplía la miniatura. */
async function saveGroupPhoto(id, thumb, full) {
  try { await commit(write(`groupPhotos/${id}`, { data: str(full) })); fullCache.set(photoKey('g:' + id, thumb), full); } catch { /* sin reglas nuevas */ }
}
export async function getGroup(id) { const d = (await getAll('groups', [id]).catch(() => ({})))[id]; return d ? groupOf(d) : null; }
export async function acceptGroup(id) { const me = (await live()).uid; await commit(arrayOps(`groups/${id}`, [['members', 'appendMissingElements', [me]], ['invited', 'removeAllFromArray', [me]]])); }
export async function declineGroup(id) { const me = (await live()).uid; await commit(arrayOps(`groups/${id}`, [['invited', 'removeAllFromArray', [me]]])); }
export async function leaveGroup(id) { const me = (await live()).uid; await commit(arrayOps(`groups/${id}`, [['members', 'removeAllFromArray', [me]]])); }
export async function kickFromGroup(id, uidToRemove) { await commit(arrayOps(`groups/${id}`, [['members', 'removeAllFromArray', [uidToRemove]]])); }
// se invita de uno en uno: así lo comprueban las reglas (cada persona invita a amigos suyos)
export async function inviteToGroup(id, uids) { for (const u of uids) await commit(arrayOps(`groups/${id}`, [['invited', 'appendMissingElements', [u]]])); }
export async function deleteGroup(id) { await commit(del(`groups/${id}`)); }
export async function editGroup(id, { name, desc, photo, full }) {
  const n = name.trim().slice(0, 40);
  if (!n) throw new Error('Ponle un nombre al grupo');
  await commit(writeMask(`groups/${id}`, { name: str(n), desc: str((desc || '').trim().slice(0, 200)), photo: str(photo || '') }, ['name', 'desc', 'photo']));
  if (photo && full) await saveGroupPhoto(id, photo, full);
}
/** Perfiles (nombre y foto) de varias personas, por uid. */
async function profilesOf(uids) { const d = await getAll('users', [...new Set(uids)]); return new Map(uids.map((u) => [u, profile(u, d[u])])); }

// ───────── chat ─────────

const pairId = (a, b) => (a < b ? `${a}_${b}` : `${b}_${a}`);
const readKey = (pair) => 'ev.chatRead.' + pair;
const chatRead = (pair) => Number(localStorage.getItem(readKey(pair)) || 0);
/** Amigos y grupos con mensajes sin leer (para el punto de la lista y el de la cabecera). Los grupos van con la clave «g:<id>». */
const unread = new Map();
let friendUidsCache = [], friendsFetchedAt = 0;
/** Solicitudes de amistad e invitaciones a grupos que esperan respuesta (también encienden el punto de la cabecera). */
let pending = 0;
export const anyUnread = () => pending > 0 || accessRequests > 0 || [...unread.values()].some(Boolean);
const paintBadge = () => document.querySelector('.top-row .round[aria-label=Amigos]')?.classList.toggle('badge', anyUnread());

/** Un chat es con un amigo (se identifica por su uid) o con un grupo (clave «g:<id>»). */
const isGroup = (key) => typeof key === 'string' && key.startsWith('g:');
/** Dónde vive el chat en Firestore: chats/<pareja> o groups/<id>. */
const chatBase = async (key) => (isGroup(key) ? `groups/${key.slice(2)}` : `chats/${pairId((await live()).uid, key)}`);
/** Clave con la que se recuerda hasta dónde has leído. */
const chatKey = (key) => (isGroup(key) ? key : pairId(session.uid, key));
/** Anota quién escribió el último mensaje y cuándo (en el documento del chat o en el del grupo). */
// (en el chat entre amigos solo se escribe `lastFrom` y `lastAt`, sin tocar `reads`; si el documento no existe todavía se crea)
const metaWrite = (base, me) => (base.startsWith('groups/') ? writeMask(base, { lastFrom: str(me) }, ['lastFrom'], 'lastAt')
  : { update: { name: `${DB}/${base}`, fields: { lastFrom: str(me) } }, updateMask: { fieldPaths: ['lastFrom'] }, updateTransforms: [{ fieldPath: 'lastAt', setToServerValue: 'REQUEST_TIME' }] });

// ───── «visto»: un check gris = enviado, dos grises = entregado, dos azules = leído ─────
/** Confirmación de lectura activada (Ajustes). Si se desactiva, ni se manda ni se ve el visto de los demás. */
const receiptsOn = () => localStorage.getItem('ev.receipts') !== '0';
/** Marca que has leído el chat con un amigo hasta ahora. */
export async function sendReadReceipt(friendUid) {
  if (isGroup(friendUid) || !receiptsOn()) return;
  const me = (await live()).uid, base = await chatBase(friendUid);
  await commit({ update: { name: `${DB}/${base}`, fields: {} }, updateMask: { fieldPaths: [] }, currentDocument: { exists: true },
    updateTransforms: [{ fieldPath: `reads.\`${me}\``, setToServerValue: 'REQUEST_TIME' }] });
}
/** Hasta cuándo ha leído tu amigo el chat (`read`) y la última vez que estuvo conectado (`seen`, para el «entregado»). */
async function chatReceipts(friendUid) {
  const me = (await live()).uid, pair = pairId(me, friendUid);
  const [c, p] = await Promise.all([getAll('chats', [pair]), getAll('presence', [friendUid]).catch(() => ({}))]);
  const t = c[pair]?.fields?.reads?.mapValue?.fields?.[friendUid]?.timestampValue;
  return { read: t ? Date.parse(t) : 0, seen: time(p[friendUid], 'lastSeen') };
}

const msgOf = (d, me) => ({ id: idOf(d.name), from: text(d, 'from'), mine: text(d, 'from') === me, text: text(d, 'text'), at: time(d, 'at'), kind: text(d, 'kind'), dur: Number(d.fields?.dur?.integerValue || 0), mime: text(d, 'mime'), game: text(d, 'game'), mins: Number(d.fields?.mins?.integerValue || 0), rq: text(d, 'rq'), rf: text(d, 'rf'), del: d.fields?.del?.booleanValue === true });

async function queryUnder(parent, structured) {
  const arr = JSON.parse(await postText(`${DOCS}/${parent}:runQuery`, JSON.stringify({ structuredQuery: structured }), { token: (await live()).idToken }));
  return arr.filter((r) => r.document).map((r) => r.document);
}
const orderByAt = (direction) => [{ field: { fieldPath: 'at' }, direction }];

/** Mira si algún amigo te ha escrito algo que no has leído (una lectura por amigo). */
async function checkChats() {
  const me = (await live()).uid;
  if (!friendUidsCache.length || Date.now() - friendsFetchedAt > 60000) {
    friendUidsCache = (await query('friends', filter('members', 'ARRAY_CONTAINS', str(me)))).map((d) => list(d, 'members').find((u) => u !== me));
    friendsFetchedAt = Date.now();
  }
  if (friendUidsCache.length) {
    const metas = await getAll('chats', friendUidsCache.map((u) => pairId(me, u)));
    for (const u of friendUidsCache) {
      const pair = pairId(me, u), meta = metas[pair];
      unread.set(u, !!meta && text(meta, 'lastFrom') !== me && time(meta, 'lastAt') > chatRead(pair));
    }
  }
  // grupos, invitaciones a grupos y solicitudes de amistad
  try {
    const [mine, invites, reqs] = await Promise.all([
      query('groups', filter('members', 'ARRAY_CONTAINS', str(me))), query('groups', filter('invited', 'ARRAY_CONTAINS', str(me))), query('requests', filter('to', 'EQUAL', str(me)))]);
    for (const k of [...unread.keys()]) if (isGroup(k) && !mine.some((g) => 'g:' + idOf(g.name) === k)) unread.delete(k);
    for (const g of mine) { const key = 'g:' + idOf(g.name), from = text(g, 'lastFrom'); unread.set(key, !!from && from !== me && time(g, 'lastAt') > chatRead(key)); }
    pending = invites.length + reqs.length;
  } catch { /* sin reglas de grupos: no pasa nada */ }
  paintBadge();
}

/** Mensajes del chat: los 50 últimos si `after` es 0, o solo los posteriores a `after` (ms). */
async function chatMessages(friendUid, after) {
  const me = (await live()).uid, path = await chatBase(friendUid), base = { from: [{ collectionId: 'messages' }] };
  const q = after <= 0 ? { ...base, orderBy: orderByAt('DESCENDING'), limit: 50 }
    : { ...base, where: filter('at', 'GREATER_THAN', { timestampValue: new Date(after).toISOString() }), orderBy: orderByAt('ASCENDING'), limit: 100 };
  const msgs = (await queryUnder(path, q)).map((d) => (msgOf(d, me)));
  return after > 0 ? msgs : msgs.reverse();
}

/** Los 50 mensajes anteriores a `before` (ms): se piden al subir en la conversación, así el historial no tiene límite. */
async function chatOlder(friendUid, before) {
  const me = (await live()).uid, path = await chatBase(friendUid);
  const q = { from: [{ collectionId: 'messages' }], where: filter('at', 'LESS_THAN', { timestampValue: new Date(before).toISOString() }), orderBy: orderByAt('DESCENDING'), limit: 50 };
  return (await queryUnder(path, q)).map((d) => (msgOf(d, me))).reverse();
}

/** `reply` = { msg, preview }: mensaje al que se responde; se guarda un extracto y su autor para enseñarlo encima. */
async function sendMessage(friendUid, textMsg, reply) {
  const me = (await live()).uid, base = await chatBase(friendUid), t = textMsg.trim().slice(0, 5000);
  if (!t) return;
  await commit(
    write(`${base}/messages/${uid()}`, { from: str(me), text: str(t), ...(reply ? { rid: str(reply.msg.id), rq: str(reply.preview.slice(0, 120)), rf: str(reply.msg.from || (reply.msg.mine ? me : friendUid)) } : {}) }, { serverTime: 'at' }),
    metaWrite(base, me));
}

/** Borra un mensaje propio para los dos: queda vacío y marcado, y si llevaba audio o foto se borra también su contenido. */
async function deleteMessage(friendUid, id, kind) {
  const base = await chatBase(friendUid);
  await commit(writeMask(`${base}/messages/${id}`, { del: boolV(true), text: str(''), rq: str('') }, ['del', 'text', 'rq'], 'delAt'),
    ...(kind === 'audio' || kind === 'image' ? [del(`${base}/audio/${id}`)] : []));
}

/** Mensajes borrados desde `since` (ms): así el otro lado los ve sin volver a leer todo el chat. */
async function chatDeletions(friendUid, since) {
  const path = await chatBase(friendUid);
  const q = { from: [{ collectionId: 'messages' }], where: filter('delAt', 'GREATER_THAN', { timestampValue: new Date(since).toISOString() }), orderBy: [{ field: { fieldPath: 'delAt' }, direction: 'ASCENDING' }], limit: 50 };
  const docs = await queryUnder(path, q);
  return { ids: docs.map((d) => idOf(d.name)), max: Math.max(0, ...docs.map((d) => time(d, 'delAt'))) };
}

function markRead(friendUid, at) {
  if (!session) return;
  localStorage.setItem(readKey(chatKey(friendUid)), String(at));
  unread.set(friendUid, false);
  paintBadge();
}

// ───── ajedrez: partidas en la nube ─────

const writeMask = (path, fields, mask, serverTime) => ({
  update: { name: `${DB}/${path}`, fields }, updateMask: { fieldPaths: mask }, currentDocument: { exists: true },
  ...(serverTime ? { updateTransforms: [{ fieldPath: serverTime, setToServerValue: 'REQUEST_TIME' }] } : {}),
});
const gameOf = (d, id) => (d ? {
  id, creator: text(d, 'creator'), joiner: text(d, 'joiner'), white: text(d, 'white'), black: text(d, 'black'), status: text(d, 'status'),
  mins: Number(d.fields?.mins?.integerValue || 0), moves: list(d, 'moves'), wms: Number(d.fields?.wms?.integerValue || 0), bms: Number(d.fields?.bms?.integerValue || 0),
  lastAt: time(d, 'lastAt'), result: text(d, 'result'), reason: text(d, 'reason'), drawOffer: text(d, 'drawOffer'),
} : null);

async function getGame(friendUid, id) {
  const base = await chatBase(friendUid);
  return gameOf((await getAll(`${base}/games`, [id]))[id], id);
}

/** Crea la partida y manda al chat la invitación (el id de la partida es el del mensaje). `mins` = minutos por jugador, 0 = sin tiempo. */
async function createGame(friendUid, mins) {
  const me = (await live()).uid, base = await chatBase(friendUid), id = uid();
  await commit(
    write(`${base}/games/${id}`, { creator: str(me), joiner: str(''), white: str(''), black: str(''), status: str('waiting'), mins: intV(mins), moves: strs([]), wms: intV(0), bms: intV(0), result: str(''), reason: str(''), drawOffer: str('') }, { serverTime: 'lastAt' }),
    write(`${base}/messages/${id}`, { from: str(me), text: str(''), kind: str('chess'), game: str(id), mins: intV(mins) }, { serverTime: 'at' }),
    metaWrite(base, me));
  return id;
}

/** Unirse a una partida: los colores se reparten al azar entre los dos. */
async function joinGame(friendUid, g) {
  const me = (await live()).uid, base = await chatBase(friendUid), iAmWhite = Math.random() < 0.5, ms = g.mins * 60000;
  await commit(writeMask(`${base}/games/${g.id}`,
    { status: str('playing'), joiner: str(me), white: str(iAmWhite ? me : g.creator), black: str(iAmWhite ? g.creator : me), wms: intV(ms), bms: intV(ms) },
    ['status', 'joiner', 'white', 'black', 'wms', 'bms'], 'lastAt'));
}

/** Manda una jugada: la lista completa de jugadas, los relojes y, si la partida acaba con ella, el resultado. */
async function sendMove(friendUid, id, moves, wms, bms, end) {
  const base = await chatBase(friendUid);
  const fields = { moves: strs(moves), wms: intV(wms), bms: intV(bms), drawOffer: str('') }, mask = ['moves', 'wms', 'bms', 'drawOffer'];
  if (end) { Object.assign(fields, { status: str('finished'), result: str(end.result), reason: str(end.reason) }); mask.push('status', 'result', 'reason'); }
  await commit(writeMask(`${base}/games/${id}`, fields, mask, 'lastAt'));
}

async function endGame(friendUid, id, result, reason) {
  const base = await chatBase(friendUid);
  await commit(writeMask(`${base}/games/${id}`, { status: str('finished'), result: str(result), reason: str(reason), drawOffer: str('') }, ['status', 'result', 'reason', 'drawOffer']));
}

async function offerDraw(friendUid, id, uidOrEmpty) {
  const base = await chatBase(friendUid);
  await commit(writeMask(`${base}/games/${id}`, { drawOffer: str(uidOrEmpty) }, ['drawOffer']));
}

const chessApi = (friend, id) => ({
  me: () => session.uid,
  get: () => getGame(friend.uid, id),
  join: (g) => joinGame(friend.uid, g),
  move: (moves, wms, bms, end) => sendMove(friend.uid, id, moves, wms, bms, end),
  end: (result, reason) => endGame(friend.uid, id, result, reason),
  offer: (u) => offerDraw(friend.uid, id, u),
  serverNow,
  profile: async (u) => (await profilesOf([u])).get(u),
  meInfo: async () => ({ username: session.username, photo: (await myProfile().catch(() => ({ photo: '' }))).photo }),
});

/** Elegir cuánto tiempo tiene cada jugador. Devuelve los minutos (0 = sin tiempo) o null si se cancela. */
function pickTime() {
  return new Promise((resolve) => {
    let chosen = null;
    const opt = (label, mins) => h('button', { class: 'time-option', onclick: () => { chosen = mins; m.close(); } }, h('b', {}, label));
    const m = modal({
      title: 'Tiempo por jugador',
      content: h('div', { class: 'stack' }, opt('Sin tiempo', 0), opt('3 minutos', 3), opt('5 minutos', 5), opt('10 minutos', 10), opt('15 minutos', 15), opt('30 minutos', 30)),
      actions: [{ label: 'Cancelar' }],
      onClose: () => resolve(chosen),
    });
  });
}

// ───── Evapoly: salas en la nube ─────

const roomOf = (d, id) => (d ? {
  id, host: text(d, 'host'), invited: list(d, 'invited'), players: list(d, 'players'), status: text(d, 'status'), acts: list(d, 'acts'),
  tok: Object.fromEntries(Object.entries(d.fields?.tok?.mapValue?.fields || {}).map(([k, v]) => [k, Number(v.integerValue)])),
  money: Number(d.fields?.money?.integerValue || 1500), goBonus: d.fields?.goBonus?.booleanValue === true, auction: d.fields?.auction?.booleanValue === true,
  pot: d.fields?.pot?.booleanValue !== false, dblBonus: d.fields?.dblBonus?.booleanValue === true, rails: d.fields?.rails?.booleanValue === true, ownerFree: d.fields?.ownerFree?.booleanValue === true, shop: d.fields?.shop?.booleanValue === true, events: d.fields?.events?.booleanValue === true, goals: d.fields?.goals?.booleanValue === true,
  seed: Number(d.fields?.seed?.integerValue || 0), group: text(d, 'group'),
} : null);
const getRoom = async (id) => roomOf((await getAll('rooms', [id]).catch(() => ({})))[id], id);

/** Crea la sala (con la ficha 0 para quien la crea) y manda la invitación al chat del amigo. */
async function createRoom(friendUid) {
  const me = (await live()).uid, base = await chatBase(friendUid), id = uid(), grp = isGroup(friendUid) ? friendUid.slice(2) : null;
  await commit(
    write(`rooms/${id}`, { host: str(me), ...(grp ? { group: str(grp) } : {}), invited: strs(grp ? [] : [friendUid]), players: strs([me]), tok: { mapValue: { fields: { [me]: intV(0) } } }, money: intV(1500), goBonus: boolV(false), auction: boolV(true), pot: boolV(true), dblBonus: boolV(false), rails: boolV(false), ownerFree: boolV(false), shop: boolV(false), events: boolV(false), goals: boolV(false), status: str('lobby'), seed: intV(0), acts: strs([]) }, { serverTime: 'at' }),
    write(`${base}/messages/${id}`, { from: str(me), text: str(''), kind: str('poly'), game: str(id) }, { serverTime: 'at' }),
    metaWrite(base, me));
  return id;
}

const polyApi = (id) => ({
  me: () => session.uid,
  get: () => getRoom(id),
  profiles: async (uids) => { const d = await getAll('users', uids); return Object.fromEntries(uids.map((u) => [u, profile(u, d[u])])); },
  friends: async () => (await overview()).friends.map((f) => f.profile),
  invite: async (room, friendUid) => {
    const me = (await live()).uid, pair = pairId(me, friendUid);
    await commit(
      writeMask(`rooms/${room.id}`, { invited: strs([...room.invited, friendUid]) }, ['invited']),
      write(`chats/${pair}/messages/${uid()}`, { from: str(me), text: str(''), kind: str('poly'), game: str(room.id) }, { serverTime: 'at' }),
      metaWrite(`chats/${pair}`, me));
  },
  join: async (room, tok) => { const me = (await live()).uid; await commit(writeMask(`rooms/${room.id}`, { players: strs([...room.players, me]), tok: { mapValue: { fields: { [me]: intV(tok) } } } }, ['players', `tok.\`${me}\``])); },
  leave: async (room) => { const me = (await live()).uid; await commit(writeMask(`rooms/${room.id}`, { players: strs(room.players.filter((u) => u !== me)) }, ['players'])); },
  setCfg: async (room, c) => { await commit(writeMask(`rooms/${room.id}`, { money: intV(c.money), goBonus: boolV(c.goBonus), auction: boolV(c.auction), pot: boolV(c.pot), dblBonus: boolV(c.dblBonus), rails: boolV(c.rails), ownerFree: boolV(c.ownerFree), shop: boolV(c.shop), events: boolV(c.events), goals: boolV(c.goals) }, ['money', 'goBonus', 'auction', 'pot', 'dblBonus', 'rails', 'ownerFree', 'shop', 'events', 'goals'])); },
  setTok: async (room, tok) => { const me = (await live()).uid; await commit(writeMask(`rooms/${room.id}`, { tok: { mapValue: { fields: { [me]: intV(tok) } } } }, [`tok.\`${me}\``])); },
  start: async (room, seed) => { await commit(writeMask(`rooms/${room.id}`, { status: str('playing'), seed: intV(seed) }, ['status', 'seed'])); },
  act: async (room, acts, over) => { await commit(writeMask(`rooms/${room.id}`, { acts: strs(acts), ...(over ? { status: str('finished') } : {}) }, over ? ['acts', 'status'] : ['acts'])); },
  remove: async (room) => { await commit(del(`rooms/${room.id}`)); },
});

// ───── Wordle versus: salas en la nube ─────

const wroomOf = (d, id) => (d ? {
  id, host: text(d, 'host'), invited: list(d, 'invited'), players: list(d, 'players'), status: text(d, 'status'), group: text(d, 'group'),
  rounds: Number(d.fields?.rounds?.integerValue || 3), timer: d.fields?.timer?.booleanValue === true, secs: Number(d.fields?.secs?.integerValue || 60), same: d.fields?.same?.booleanValue !== false, seed: Number(d.fields?.seed?.integerValue || 0),
  g: Object.fromEntries(Object.entries(d.fields?.g?.mapValue?.fields || {}).map(([u, v]) => {
    const f = v.mapValue?.fields || {};
    return [u, { w: f.w?.stringValue || '', rs: f.rs?.stringValue || '', st: Number(f.st?.integerValue || 0) }];
  })),
} : null);
const getWRoom = async (id) => wroomOf((await getAll('wrooms', [id]).catch(() => ({})))[id], id);

/** Crea la sala del Wordle versus (3 rondas, sin temporizador) y manda la invitación al chat. */
async function createWRoom(friendUid) {
  const me = (await live()).uid, base = await chatBase(friendUid), id = uid(), grp = isGroup(friendUid) ? friendUid.slice(2) : null;
  await commit(
    write(`wrooms/${id}`, { host: str(me), ...(grp ? { group: str(grp) } : {}), invited: strs(grp ? [] : [friendUid]), players: strs([me]), status: str('lobby'), rounds: intV(3), timer: boolV(false), secs: intV(60), same: boolV(true), seed: intV(0), g: { mapValue: { fields: {} } } }, { serverTime: 'at' }),
    write(`${base}/messages/${id}`, { from: str(me), text: str(''), kind: str('wvs'), game: str(id) }, { serverTime: 'at' }),
    metaWrite(base, me));
  return id;
}

const wvsApi = (id) => ({
  me: () => session.uid,
  get: () => getWRoom(id),
  profiles: async (uids) => { const d = await getAll('users', uids); return Object.fromEntries(uids.map((u) => [u, profile(u, d[u])])); },
  friends: async () => (await overview()).friends.map((f) => f.profile),
  invite: async (room, friendUid) => {
    const me = (await live()).uid, pair = pairId(me, friendUid);
    await commit(
      writeMask(`wrooms/${room.id}`, { invited: strs([...room.invited, friendUid]) }, ['invited']),
      write(`chats/${pair}/messages/${uid()}`, { from: str(me), text: str(''), kind: str('wvs'), game: str(room.id) }, { serverTime: 'at' }),
      metaWrite(`chats/${pair}`, me));
  },
  join: async (room) => { await commit(writeMask(`wrooms/${room.id}`, { players: strs([...room.players, (await live()).uid]) }, ['players'])); },
  leave: async (room) => { const me = (await live()).uid; await commit(writeMask(`wrooms/${room.id}`, { players: strs(room.players.filter((u) => u !== me)) }, ['players'])); },
  setCfg: async (room, c) => { await commit(writeMask(`wrooms/${room.id}`, { rounds: intV(c.rounds), timer: boolV(c.timer), secs: intV(c.secs || 60), same: boolV(c.same !== false) }, ['rounds', 'timer', 'secs', 'same'])); },
  start: async (room, seed) => { await commit(writeMask(`wrooms/${room.id}`, { status: str('playing'), seed: intV(seed) }, ['status', 'seed'])); },
  /** Guarda el avance propio ({ w, rs, st }); `over` marca la sala como terminada. */
  progress: async (room, e, over) => {
    const me = (await live()).uid;
    await commit(writeMask(`wrooms/${room.id}`, { g: { mapValue: { fields: { [me]: { mapValue: { fields: { w: str(e.w), rs: str(e.rs), st: intV(e.st) } } } } } }, ...(over ? { status: str('finished') } : {}) }, ['g.`' + me + '`', ...(over ? ['status'] : [])]));
  },
  remove: async (room) => { await commit(del(`wrooms/${room.id}`)); },
});

// ───── Hundir la flota: salas en la nube ─────

const strMap = (d, k) => Object.fromEntries(Object.entries(d.fields?.[k]?.mapValue?.fields || {}).map(([u, v]) => [u, v.stringValue || '']));
const froomOf = (d, id) => (d ? {
  id, host: text(d, 'host'), invited: list(d, 'invited'), players: list(d, 'players'), status: text(d, 'status'), group: text(d, 'group'),
  adj: d.fields?.adj?.booleanValue === true, again: d.fields?.again?.booleanValue !== false, shots: Math.min(5, Math.max(1, Number(d.fields?.shots?.integerValue || 1))), reveal: d.fields?.reveal?.booleanValue === true, seed: Number(d.fields?.seed?.integerValue || 0),
  h: strMap(d, 'h'), s: strMap(d, 's'), a: strMap(d, 'a'), v: strMap(d, 'v'), rv: strMap(d, 'rv'), ff: text(d, 'ff'),
} : null);
const getFRoom = async (id) => froomOf((await getAll('frooms', [id]).catch(() => ({})))[id], id);
const emptyMap = () => ({ mapValue: { fields: {} } });
const oneOf = (me, v) => ({ mapValue: { fields: { [me]: str(v) } } });

/** Crea la sala de Hundir la flota (los barcos no se tocan, repite turno quien acierta) y manda la invitación al chat. */
async function createFRoom(friendUid) {
  const me = (await live()).uid, base = await chatBase(friendUid), id = uid(), grp = isGroup(friendUid) ? friendUid.slice(2) : null;
  await commit(
    write(`frooms/${id}`, { host: str(me), ...(grp ? { group: str(grp) } : {}), invited: strs(grp ? [] : [friendUid]), players: strs([me]), status: str('lobby'), adj: boolV(false), again: boolV(true), shots: intV(1), reveal: boolV(true), seed: intV(0), h: emptyMap(), s: emptyMap(), a: emptyMap(), v: emptyMap(), rv: emptyMap() }, { serverTime: 'at' }),
    write(`${base}/messages/${id}`, { from: str(me), text: str(''), kind: str('fleet'), game: str(id) }, { serverTime: 'at' }),
    metaWrite(base, me));
  return id;
}

const fleetApi = (id) => ({
  me: () => session.uid,
  get: () => getFRoom(id),
  profiles: async (uids) => { const d = await getAll('users', uids); return Object.fromEntries(uids.map((u) => [u, profile(u, d[u])])); },
  friends: async () => (await overview()).friends.map((f) => f.profile),
  invite: async (room, friendUid) => {
    const me = (await live()).uid, pair = pairId(me, friendUid);
    await commit(
      writeMask(`frooms/${room.id}`, { invited: strs([...room.invited, friendUid]) }, ['invited']),
      write(`chats/${pair}/messages/${uid()}`, { from: str(me), text: str(''), kind: str('fleet'), game: str(room.id) }, { serverTime: 'at' }),
      metaWrite(`chats/${pair}`, me));
  },
  join: async (room) => { await commit(writeMask(`frooms/${room.id}`, { players: strs([...room.players, (await live()).uid]) }, ['players'])); },
  leave: async (room) => { await commit(writeMask(`frooms/${room.id}`, { players: strs([room.host]) }, ['players'])); },
  setCfg: async (room, c) => { await commit(writeMask(`frooms/${room.id}`, { adj: boolV(c.adj), again: boolV(c.again), shots: intV(c.shots || 1), reveal: boolV(c.reveal === true) }, ['adj', 'again', 'shots', 'reveal'])); },
  start: async (room, seed) => { await commit(writeMask(`frooms/${room.id}`, { status: str('playing'), seed: intV(seed) }, ['status', 'seed'])); },
  /** Deja el hash de la flota (una sola vez). */
  place: async (room, hash) => { const me = (await live()).uid; await commit(writeMask(`frooms/${room.id}`, { h: oneOf(me, hash) }, ['h.`' + me + '`'])); },
  /** Todos mis disparos hasta ahora («NN» por disparo). */
  shoot: async (room, shots) => { const me = (await live()).uid; await commit(writeMask(`frooms/${room.id}`, { s: oneOf(me, shots) }, ['s.`' + me + '`'])); },
  /** Todas mis respuestas hasta ahora; si con esta pierdo la última flota, la partida termina y revelo la mía (`reveal`). */
  answer: async (room, ans, reveal, rv) => {
    const me = (await live()).uid;
    await commit(writeMask(`frooms/${room.id}`, { a: oneOf(me, ans), ...(reveal ? { v: oneOf(me, reveal), status: str('finished') } : {}), ...(rv ? { rv: oneOf(me, rv) } : {}) },
      ['a.`' + me + '`', ...(reveal ? ['v.`' + me + '`', 'status'] : []), ...(rv ? ['rv.`' + me + '`'] : [])]));
  },
  reveal: async (room, reveal) => { const me = (await live()).uid; await commit(writeMask(`frooms/${room.id}`, { v: oneOf(me, reveal) }, ['v.`' + me + '`'])); },
  /** El ganador cierra la partida cuando ya ha hundido los 5 barcos del rival. */
  finish: async (room) => { await commit(writeMask(`frooms/${room.id}`, { status: str('finished') }, ['status'])); },
  forfeit: async (room, reveal) => {
    const me = (await live()).uid;
    await commit(writeMask(`frooms/${room.id}`, { status: str('finished'), ff: str(me), ...(reveal ? { v: oneOf(me, reveal) } : {}) }, ['status', 'ff', ...(reveal ? ['v.`' + me + '`'] : [])]));
  },
  remove: async (room) => { await commit(del(`frooms/${room.id}`)); },
});

// ───── audios ─────

const MAX_AUDIO_MS = 120000;
const mmss = (ms) => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;
const blobToB64 = (blob) => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1]); r.onerror = rej; r.readAsDataURL(blob); });

/** Manda un audio: el contenido va en su propio documento y el mensaje solo lleva la duración (así el chat carga ligero). */
async function sendAudio(friendUid, blob, mime, durMs) {
  const me = (await live()).uid, base = await chatBase(friendUid), b64 = await blobToB64(blob);
  if (b64.length > 700000) throw new Error('El audio es demasiado largo');
  const id = uid();
  await commit(
    write(`${base}/audio/${id}`, { from: str(me), data: str(b64) }),
    write(`${base}/messages/${id}`, { from: str(me), text: str(''), kind: str('audio'), dur: intV(durMs), mime: str(mime.slice(0, 39)) }, { serverTime: 'at' }),
    metaWrite(base, me));
}

/** Reduce la foto (lado largo 1280 px, JPEG) hasta que quepa en un documento (< 700.000 caracteres en base64). */
async function photoToB64(file) {
  const bmp = await createImageBitmap(file).catch(() => null);
  if (!bmp) throw new Error('Solo se pueden enviar fotos');
  let k = Math.min(1, 1280 / Math.max(bmp.width, bmp.height)), q = 0.82;
  for (;;) {
    const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(bmp.width * k)); c.height = Math.max(1, Math.round(bmp.height * k));
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    const b64 = c.toDataURL('image/jpeg', q).split(',')[1];
    if (b64.length < 650000) return b64;
    if (q > 0.5) q -= 0.1; else k *= 0.8;
  }
}

/** Manda una foto: el contenido va en su propio documento y el mensaje solo avisa de que es una foto. */
async function sendPhoto(friendUid, file) {
  if (!file.type.startsWith('image/')) throw new Error('Solo se pueden enviar fotos');
  const me = (await live()).uid, base = await chatBase(friendUid), b64 = await photoToB64(file), id = uid();
  await commit(
    write(`${base}/audio/${id}`, { from: str(me), data: str(b64) }),
    write(`${base}/messages/${id}`, { from: str(me), text: str(''), kind: str('image'), mime: str('image/jpeg') }, { serverTime: 'at' }),
    metaWrite(base, me));
}

const photoCache = new Map();
async function photoUrl(friendUid, msg) {
  if (photoCache.has(msg.id)) return photoCache.get(msg.id);
  const data = text((await getAll(`${await chatBase(friendUid)}/audio`, [msg.id]))[msg.id], 'data');
  if (!data) throw new Error('No se pudo cargar la foto');
  const url = `data:image/jpeg;base64,${data}`;
  photoCache.set(msg.id, url);
  return url;
}

const audioCache = new Map();
async function audioUrl(friendUid, msg) {
  if (audioCache.has(msg.id)) return audioCache.get(msg.id);
  const data = text((await getAll(`${await chatBase(friendUid)}/audio`, [msg.id]))[msg.id], 'data');
  if (!data) throw new Error('No se pudo cargar el audio');
  const url = `data:${(msg.mime || 'audio/mp4').split(';')[0]};base64,${data}`;
  audioCache.set(msg.id, url);
  return url;
}

async function startRecording() {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  const type = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm'].find((t) => window.MediaRecorder?.isTypeSupported(t));
  const rec = new MediaRecorder(stream, type ? { mimeType: type, audioBitsPerSecond: 24000 } : { audioBitsPerSecond: 24000 });
  const chunks = [];
  rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
  rec.start();
  return { rec, stream, chunks, startedAt: Date.now(), type: rec.mimeType || type || 'audio/webm' };
}
const stopRecording = (r) => new Promise((resolve) => {
  r.rec.onstop = () => { r.stream.getTracks().forEach((t) => t.stop()); resolve({ blob: new Blob(r.chunks, { type: r.type }), mime: r.type, dur: Date.now() - r.startedAt }); };
  r.rec.stop();
});

let playing = null; // { id, audio, stop() }: solo suena un audio a la vez
function stopPlaying() { playing?.stop(); playing = null; }

/** Propeva Hunt está en construcción: solo puede abrirlo (para verlo y probarlo) la persona con el usuario «adripollo». Para el resto sale bloqueado. */
const propevaUnlocked = () => (session?.username || '').toLowerCase() === 'adripollo';

/** Lista de minijuegos del clip del chat: Wordle, Evadrez, Evapoly, Wordle versus y Hundir la flota (y Propeva Hunt, bloqueado salvo para su creador). */
function openGames(onWordle, onChess, onPoly, onWvs, onFleet, onProp) {
  const row = (name, sub, fn, ico) => h('button', { class: 'game-row' + (fn ? '' : ' locked'), disabled: !fn, onclick: fn ? () => { m.close(); fn(); } : null },
    icon(ico || (fn ? 'grid' : 'lock'), 22), h('div', {}, name, sub ? h('small', {}, sub) : null));
  const m = modal({
    title: 'Minijuegos',
    content: h('div', { class: 'stack' }, row('Wordle', null, onWordle), row('Evadrez', null, onChess, 'pawn'), row('Evapoly', null, onPoly, 'mustache'), row('Wordle versus', '2 a 4 jugadores', onWvs, 'versus'), row('Hundir la flota', '2 jugadores', onFleet, 'ship'), row('Propeva Hunt', propevaUnlocked() ? 'Prototipo · solo tú puedes verlo' : 'Bloqueado · próximamente', propevaUnlocked() ? onProp : null, 'hunt')),
    actions: [{ label: 'Cerrar' }],
  });
}


// ───────── grupos: crear, ver y gestionar ─────────

/** Lista de amigos con casillas para elegir a quién invitar (`exclude` = quienes ya están o ya están invitados). */
function friendPicker(friends, exclude, max) {
  const picked = new Set(), box = h('div', { class: 'pick-list' }), note = h('small', { class: 'dim' });
  const rows = friends.filter((f) => !exclude.includes(f.uid)).map((f) => {
    const cb = h('input', { type: 'checkbox' });
    cb.addEventListener('change', () => {
      if (cb.checked && picked.size >= max) { cb.checked = false; toast(`Un grupo puede tener hasta ${MAX_GROUP} personas`); return; }
      cb.checked ? picked.add(f.uid) : picked.delete(f.uid);
      note.textContent = picked.size ? `${picked.size} elegido${picked.size === 1 ? '' : 's'}` : '';
    });
    return h('label', { class: 'person pick-row' }, avatar(f.username, f.photo, 36, null, f.uid), h('span', { class: 'grow' }, f.username), cb);
  });
  box.append(...(rows.length ? rows : [h('p', { class: 'dim small' }, 'No hay más amigos a quienes invitar.')]));
  return { el: h('div', { class: 'stack' }, box, note), selected: () => [...picked] };
}

/** Foto del grupo: botón con la vista previa; al tocarlo se elige y se recorta. */
function groupPhotoPicker(name, initial) {
  let photo = initial || '', fullPhoto_ = '';
  const holder = h('button', { class: 'plain group-photo-btn', type: 'button', 'aria-label': 'Elegir foto del grupo' });
  const placeholder = () => h('div', { class: 'avatar', style: { width: '84px', height: '84px' } }, icon('people', 38));
  const paint = () => holder.replaceChildren(photo || name() ? avatar(name() || '?', photo, 84) : placeholder(), h('small', { class: 'dim' }, photo ? 'Cambiar foto' : 'Añadir foto'));
  const file = h('input', { type: 'file', accept: 'image/*', style: { display: 'none' } });
  file.onchange = async () => {
    const f = file.files[0]; file.value = '';
    if (!f) return;
    const b = await openCrop(f);
    if (b) { photo = b.thumb; fullPhoto_ = b.full; paint(); }
  };
  holder.onclick = () => file.click();
  paint();
  return { el: h('div', { class: 'group-photo' }, holder, file), value: () => photo, full: () => fullPhoto_, repaint: paint };
}

/** «Nuevo grupo»: nombre, descripción, foto y a qué amigos se invita. `onCreated(id)` se llama al terminar. */
function openCreateGroup(friends, onCreated) {
  const name = h('input', { class: 'field', placeholder: 'Nombre del grupo', maxlength: 40 });
  const desc = h('textarea', { class: 'field', rows: 3, placeholder: 'Descripción (opcional)', maxlength: 200 });
  const photo = groupPhotoPicker(() => name.value.trim().slice(0, 1).toUpperCase(), '');
  const pick = friendPicker(friends, [], MAX_GROUP - 1);
  const m = modal({
    title: 'Nuevo grupo',
    content: h('div', { class: 'stack' }, photo.el, name, desc, h('h3', {}, 'Invitar amigos'), pick.el,
      h('small', { class: 'dim' }, 'Les llegará una invitación y entrarán cuando la acepten.')),
    actions: [{ label: 'Cancelar' }, { label: 'Crear grupo', primary: true, onClick: async () => {
      if (!name.value.trim()) { toast('Ponle un nombre al grupo'); return false; }
      try { const id = await createGroup({ name: name.value, desc: desc.value, photo: photo.value(), full: photo.full(), invite: pick.selected() }); toast('Grupo creado'); onCreated?.(id); }
      catch (e) { toast(e.message || 'No se pudo crear el grupo'); return false; }
    } }],
  });
  name.addEventListener('input', () => { if (!photo.value()) photo.repaint(); });
  setTimeout(() => name.focus(), 50);
  return m;
}

/** Información del grupo: cualquier miembro puede editarlo e invitar; quien lo creó además echa a gente y lo elimina, y los demás pueden salir. */
function openGroupInfo(group0, { onChanged, onGone } = {}) {
  const me = session.uid;
  let g = group0, profs = new Map(), m;
  const body = h('div', { class: 'stack group-info' });
  const isOwner = () => g.owner === me;
  async function reload() {
    const fresh = await getGroup(g.id);
    if (!fresh || !fresh.members.includes(me)) { m.close(); onGone?.(); return; }
    g = fresh;
    profs = await profilesOf([...g.members, ...g.invited]);
    paint();
    onChanged?.(g);
  }
  const run = (fn) => async () => { try { await fn(); await reload(); } catch (e) { toast(e.message || 'No se pudo completar'); } };
  const nameOf = (u) => profs.get(u)?.username || '?';

  function editDialog() {
    const name = h('input', { class: 'field', placeholder: 'Nombre del grupo', maxlength: 40, value: g.name });
    const desc = h('textarea', { class: 'field', rows: 3, placeholder: 'Descripción', maxlength: 200 }, g.desc);
    const photo = groupPhotoPicker(() => name.value.trim().slice(0, 1).toUpperCase(), g.photo);
    modal({
      title: 'Editar grupo', content: h('div', { class: 'stack' }, photo.el, name, desc),
      actions: [{ label: 'Cancelar' }, { label: 'Guardar', primary: true, onClick: async () => {
        try { await editGroup(g.id, { name: name.value, desc: desc.value, photo: photo.value(), full: photo.full() }); await reload(); }
        catch (e) { toast(e.message || 'No se pudo guardar'); return false; }
      } }],
    });
  }
  async function inviteDialog() {
    let friends = [];
    try { friends = (await overview()).friends.map((f) => f.profile); } catch (e) { toast(e.message || 'Sin conexión'); return; }
    const pick = friendPicker(friends, [...g.members, ...g.invited], MAX_GROUP - g.members.length - g.invited.length);
    modal({
      title: 'Invitar al grupo', content: pick.el,
      actions: [{ label: 'Cancelar' }, { label: 'Invitar', primary: true, onClick: async () => {
        const sel = pick.selected();
        if (!sel.length) return;
        try { await inviteToGroup(g.id, sel); toast('Invitación enviada'); await reload(); }
        catch (e) { toast(e.message || 'No se pudo invitar'); return false; }
      } }],
    });
  }

  function personRow(u, pendingInvite) {
    const kick = isOwner() && u !== me && !pendingInvite
      ? h('button', { class: 'icon-btn', 'aria-label': 'Quitar del grupo', onclick: async () => { if (await confirmDialog('Quitar del grupo', `¿Quitar a ${nameOf(u)} del grupo?`, 'Quitar')) run(() => kickFromGroup(g.id, u))(); } }, icon('userMinus', 20)) : null;
    return h('div', { class: 'person' }, avatar(nameOf(u), profs.get(u)?.photo || '', 38, null, u),
      h('span', { class: 'grow' }, nameOf(u) + (u === me ? ' (tú)' : '')),
      u === g.owner ? h('small', { class: 'dim' }, 'Creador') : pendingInvite ? h('small', { class: 'dim' }, 'Invitado') : null, kick);
  }
  function paint() {
    body.replaceChildren(
      h('div', { class: 'group-head' }, avatar(g.name, g.photo, 84, null, 'g:' + g.id), h('h2', {}, g.name), g.desc ? h('p', { class: 'dim' }, g.desc) : h('p', { class: 'dim small' }, 'Sin descripción')),
      h('h3', {}, `Miembros (${g.members.length}/${MAX_GROUP})`), ...g.members.map((u) => personRow(u, false)),
      ...(g.invited.length ? [h('h3', {}, 'Invitaciones pendientes'), ...g.invited.map((u) => personRow(u, true))] : []),
      h('div', { class: 'stack' },
        h('div', { class: 'row gap' },
          h('button', { class: 'btn outline', onclick: editDialog }, icon('pen', 18), ' Editar'),
          h('button', { class: 'btn outline', disabled: g.members.length + g.invited.length >= MAX_GROUP, onclick: inviteDialog }, icon('userPlus', 18), ' Invitar')),
      isOwner()
        ? h('button', { class: 'text-btn danger', onclick: async () => {
            if (!(await confirmDialog('Eliminar grupo', 'Se eliminará para todos y se perderán sus mensajes.', 'Eliminar'))) return;
            try { await deleteGroup(g.id); m.close(); onGone?.(); } catch (e) { toast(e.message || 'No se pudo eliminar'); }
          } }, 'Eliminar grupo')
        : h('button', { class: 'text-btn danger', onclick: async () => {
          if (!(await confirmDialog('Salir del grupo', 'Dejarás de ver sus mensajes.', 'Salir'))) return;
          try { await leaveGroup(g.id); m.close(); onGone?.(); } catch (e) { toast(e.message || 'No se pudo salir'); }
        } }, 'Salir del grupo')));
  }
  m = modal({ title: 'Grupo', content: body, wide: true, actions: [{ label: 'Cerrar', primary: true }] });
  body.replaceChildren(h('p', { class: 'dim' }, 'Cargando…'));
  reload().catch(() => { paint(); });
  return m;
}
let onGroupsChanged = null; // la pantalla de amigos se refresca cuando cambia un grupo desde su chat

/** Chat con un amigo o con un grupo (`friend.group`): los mensajes se ven en cuanto llegan (se consultan cada 3 s mientras la pantalla está abierta). */
function openChat(friend) {
  const group = friend.group || null; // si es un grupo: { id, name, desc, photo, owner, members, invited }
  let profs = new Map(); // uid -> perfil de quienes escriben en el grupo
  const knowProfs = async (uids) => { const miss = [...new Set(uids)].filter((u) => u && !profs.has(u)); if (group && miss.length) { try { profs = new Map([...profs, ...(await profilesOf(miss))]); } catch { /* se reintenta */ } } };
  const profsReady = group ? knowProfs(group.members) : Promise.resolve();
  const who = (u) => (u === session?.uid ? 'Tú' : group ? (profs.get(u)?.username || 'Alguien') : friend.username);
  const listEl = h('div', { class: 'chat-list' });
  const input = h('input', { class: 'field', placeholder: 'Mensaje', maxlength: 5000, autocomplete: 'off' });
  const clipBtn = h('button', { class: 'icon-btn', 'aria-label': 'Minijuegos', onclick: () => openGames(
    () => root.append(openWordle({ friendUid: friend.uid, post: (t) => sendMessage(friend.uid, t), onClose: () => tick() })),
    async () => {
      const mins = await pickTime();
      if (mins === null) return;
      try { const id = await createGame(friend.uid, mins); await load(); root.append(openChess({ friend, gameId: id, api: chessApi(friend, id), onClose: () => tick() })); }
      catch (e) { toast(e.message || 'No se pudo crear la partida'); }
    },
    async () => {
      try { const id = await createRoom(friend.uid); await load(); root.append(openEvapoly({ roomId: id, api: polyApi(id), onClose: () => tick() })); }
      catch (e) { toast(e.message || 'No se pudo crear la sala'); }
    },
    async () => {
      try { const id = await createWRoom(friend.uid); await load(); root.append(openWordleVs({ roomId: id, api: wvsApi(id), onClose: () => tick() })); }
      catch (e) { toast(e.message || 'No se pudo crear la sala'); }
    },
    async () => {
      try { const id = await createFRoom(friend.uid); await load(); root.append(openFleet({ roomId: id, api: fleetApi(id), onClose: () => tick() })); }
      catch (e) { toast(e.message || 'No se pudo crear la sala'); }
    },
    async () => {
      // prototipo de una sola persona (sin salas ni multijugador): nadie más puede unirse
      if (!propevaUnlocked()) return;
      try { await import('./propeva.js'); window.Propeva.open({ onClose: () => tick() }); }
      catch (e) { toast('No se pudo cargar Propeva Hunt'); }
    }) }, icon('gamepad'));
  const fileInput = h('input', { type: 'file', accept: 'image/*', style: { display: 'none' }, onchange: async () => {
    const f = fileInput.files[0]; fileInput.value = '';
    if (!f) return;
    try { await sendPhoto(friend.uid, f); await load(); listEl.scrollTop = listEl.scrollHeight; } catch (e) { toast(e.message || 'No se pudo enviar'); }
  } });
  const photoBtn = h('button', { class: 'icon-btn', 'aria-label': 'Foto', onclick: () => fileInput.click() }, icon('clip'));
  const actionBtn = h('button', { class: 'icon-btn accent' });
  const normalRow = h('div', { class: 'rec-row' }, clipBtn, photoBtn, fileInput, input, actionBtn);
  let replyTo = null;
  const replyBar = h('div', { class: 'reply-bar', style: { display: 'none' } });
  const previewOf = (m) => m.kind === 'image' ? 'Foto' : m.kind === 'audio' ? 'Audio' : m.kind === 'chess' ? 'Evadrez' : m.kind === 'wvs' ? 'Wordle versus' : m.kind === 'fleet' ? 'Hundir la flota' : m.text.slice(0, 100);
  function setReply(m) {
    replyTo = m;
    replyBar.replaceChildren(h('div', { class: 'grow' }, h('b', {}, m ? who(m.from) : ''), h('small', {}, m ? previewOf(m) : '')),
      h('button', { class: 'icon-btn', 'aria-label': 'Cancelar respuesta', onclick: () => setReply(null) }, icon('close', 18)));
    replyBar.style.display = m ? '' : 'none';
    if (m) input.focus();
  }
  const recDot = h('i', { class: 'rec-dot' }), recTime = h('span', {}, '0:00'), wave = h('canvas', { class: 'wave', width: 600, height: 72 });
  let analyser = null, waveTimer = null, ctxAudio = null; const bars = [];
  const recRow = h('div', { class: 'rec-row', style: { display: 'none' } },
    h('button', { class: 'icon-btn', 'aria-label': 'Cancelar', onclick: () => cancelRec() }, icon('trash')), recDot, wave, h('span', { class: 'rtime' }, recTime),
    h('button', { class: 'icon-btn accent', 'aria-label': 'Enviar audio', onclick: () => finishRec(true) }, icon('send')));
  // en un grupo, la cabecera (foto, nombre y número de miembros) abre la información del grupo
  const headBtn = group ? h('button', { class: 'chat-head', type: 'button', 'aria-label': 'Información del grupo', onclick: () => openGroupInfo(group, {
    onChanged: (g) => { Object.assign(group, g); paintHead(); onGroupsChanged?.(); },
    onGone: () => { onGroupsChanged?.(); close(); },
  }) }) : null;
  const paintHead = () => headBtn?.replaceChildren(avatar(group.name, group.photo, 38, null, 'g:' + group.id), h('div', { class: 'grow' }, h('h1', {}, group.name), h('small', { class: 'dim' }, `${group.members.length} miembro${group.members.length === 1 ? '' : 's'} · toca para ver el grupo`)));
  paintHead();
  const root = h('div', { class: 'pomo chat' },
    h('div', { class: 'pomo-top' }, h('button', { class: 'icon-btn', 'aria-label': 'Volver', onclick: () => close() }, icon('back')),
      group ? headBtn : avatar(friend.username, friend.photo, 38), group ? null : h('h1', {}, friend.username)),
    listEl, replyBar, h('div', { class: 'chat-input' }, normalRow, recRow));
  const seen = new Set(); let lastAt = 0, firstAt = 0, timer, hasMore = true, loadingOlder = false, recording = null, recTimer = null;
  const cardTimers = [];
  const rows = []; // filas en orden: { mine, av, el }
  const myself = myProfile().catch(() => ({ photo: '' }));
  const fmt = (t) => new Date(t).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
  // La foto sale junto al último mensaje de cada racha de la misma persona; en los demás queda el hueco.
  const refreshAvatars = () => rows.forEach((r, i) => r.av.classList.toggle('hide', rows[i + 1]?.by === r.by));

  function audioBubble(m) {
    const btn = h('button', { class: 'icon-btn', 'aria-label': 'Reproducir', style: { color: 'inherit' } }, icon('play', 20));
    const fill = h('i', {}), dur = h('span', { class: 'adur' }, mmss(m.dur));
    const paint = (on) => { btn.replaceChildren(icon(on ? 'pause' : 'play', 20)); btn.setAttribute('aria-label', on ? 'Pausar' : 'Reproducir'); };
    btn.onclick = async () => {
      if (playing?.id === m.id) { stopPlaying(); return; }
      stopPlaying();
      try {
        const audio = new Audio(await audioUrl(friend.uid, m));
        const stop = () => { audio.pause(); paint(false); fill.style.width = '0'; dur.textContent = mmss(m.dur); };
        audio.ontimeupdate = () => { fill.style.width = (m.dur ? Math.min(100, audio.currentTime * 1000 / m.dur * 100) : 0) + '%'; dur.textContent = mmss(audio.currentTime * 1000); };
        audio.onended = () => { playing = null; stop(); };
        playing = { id: m.id, stop };
        paint(true);
        await audio.play();
      } catch (e) { stopPlaying(); toast(e.message || 'No se pudo reproducir'); }
    };
    return h('div', { class: 'audio' }, btn, h('div', { class: 'abar' }, fill), dur);
  }

  /** Una foto dentro de la burbuja: se descarga al aparecer y al tocarla se ve a pantalla completa. */
  function photoBubble(m) {
    const img = h('img', { class: 'chat-photo', alt: 'Foto' });
    photoUrl(friend.uid, m).then((u) => {
      img.onload = () => { if (listEl.scrollHeight - listEl.scrollTop - listEl.clientHeight < 400) listEl.scrollTop = listEl.scrollHeight; };
      img.src = u;
    }).catch(() => { img.replaceWith(h('small', {}, 'No se pudo cargar la foto')); });
    img.onclick = () => { const v = h('div', { class: 'photo-view', onclick: () => v.remove() }, h('img', { src: img.src, alt: 'Foto' })); root.append(v); };
    return img;
  }

  /** Invitación a una partida de ajedrez: muestra cómo va y deja unirse o abrirla. */
  function chessCard(m) {
    const status = h('small', {}, ''), btn = h('button', { class: 'btn small-btn' }, 'Abrir');
    const mins = m.mins ? `${m.mins} min` : 'Sin tiempo';
    // en un grupo juegan quien la crea y la primera persona que se une: las demás la ven ocupada
    let last = null;
    const nm = (u) => (u === session?.uid ? session.username : who(u));
    const paintText = () => {
      const g = last;
      if (!g) { status.textContent = ''; return; }
      const mine = g.creator === session?.uid, player = g.white === session?.uid || g.black === session?.uid, full = !!group && g.status !== 'waiting' && !mine && !player;
      status.textContent = g.status === 'waiting' ? (mine ? 'Esperando rival' : group ? 'Busca rival' : 'Te invitan a jugar')
        : g.status === 'playing' ? (group ? `${nm(g.white)} contra ${nm(g.black)}` : 'En juego')
          : g.result === 'd' ? 'Tablas' : `Gana ${nm(g.result === 'w' ? g.white : g.black)}`;
      btn.textContent = full ? 'Completa' : g.status === 'waiting' && !mine ? 'Unirse' : 'Abrir';
      btn.disabled = full;
    };
    const paint = (g) => { last = g; paintText(); if (group && g) knowProfs([g.white, g.black, g.creator]).then(paintText); };
    const refresh = () => getGame(friend.uid, m.id).then(paint).catch(() => {});
    btn.onclick = () => root.append(openChess({ friend, gameId: m.id, api: chessApi(friend, m.id), onClose: refresh }));
    const pl = poller(async () => { const g = await getGame(friend.uid, m.id); paint(g); if (!g || g.status === 'finished') pl.stop(); return false; }, 20000, 60000);
    cardTimers.push(() => pl.stop());
    return h('div', { class: 'chess-card' }, h('img', { src: 'pieces/wN.svg', alt: '' }), h('div', { class: 'grow' }, h('b', {}, 'Evadrez'), h('small', {}, mins), status), btn);
  }

  /** Invitación al Evapoly: cómo va la sala y botón para unirse o abrirla. */
  function polyCard(m) {
    const status = h('small', {}, ''), btn = h('button', { class: 'btn small-btn' }, 'Abrir');
    const paint = (r) => {
      if (!r) { status.textContent = ''; return; }
      const inRoom = r.players.includes(session?.uid);
      status.textContent = r.status === 'lobby' ? `Sala · ${r.players.length}/4` : r.status === 'playing' ? 'En juego' : 'Terminada';
      btn.textContent = r.status === 'lobby' && !inRoom ? (r.players.length >= 4 ? 'Completa' : 'Unirse') : 'Abrir';
      // en un grupo, quien no está en la sala no puede abrirla cuando ya está llena o empezada
      btn.disabled = !!group && !inRoom && (r.status !== 'lobby' || r.players.length >= 4);
    };
    const refresh = () => getRoom(m.game).then(paint).catch(() => {});
    btn.onclick = () => root.append(openEvapoly({ roomId: m.game, api: polyApi(m.game), onClose: refresh }));
    const pl = poller(async () => { const r = await getRoom(m.game); paint(r); if (!r || r.status === 'finished') pl.stop(); return false; }, 20000, 60000);
    cardTimers.push(() => pl.stop());
    const ico = h('span', { class: 'poly-ico' }); polyIcon('dice').then((e) => ico.append(e)).catch(() => {});
    return h('div', { class: 'chess-card' }, ico, h('div', { class: 'grow' }, h('b', {}, 'Evapoly'), status), btn);
  }

  /** Invitación al Wordle versus: cómo va la sala y botón para unirse o abrirla. */
  function wvsCard(m) {
    const status = h('small', {}, ''), btn = h('button', { class: 'btn small-btn' }, 'Abrir');
    const paint = (r) => {
      if (!r) { status.textContent = ''; return; }
      const inRoom = r.players.includes(session?.uid);
      status.textContent = (r.status === 'lobby' ? `Sala · ${r.players.length}/4` : r.status === 'playing' ? 'En juego' : 'Terminada') + ` · ${r.rounds} ronda${r.rounds === 1 ? '' : 's'}${r.same ? '' : ' · palabras distintas'}${r.timer ? ' · ' + (r.secs < 60 ? r.secs + ' s' : r.secs % 60 === 0 ? r.secs / 60 + ' min' : Math.floor(r.secs / 60) + ':' + String(r.secs % 60).padStart(2, '0')) : ''}`;
      btn.textContent = r.status === 'lobby' && !inRoom ? (r.players.length >= 4 ? 'Completa' : 'Unirse') : 'Abrir';
      btn.disabled = !inRoom && (r.status !== 'lobby' || r.players.length >= 4);
    };
    const refresh = () => getWRoom(m.game).then(paint).catch(() => {});
    btn.onclick = () => root.append(openWordleVs({ roomId: m.game, api: wvsApi(m.game), onClose: refresh }));
    const pl = poller(async () => { const r = await getWRoom(m.game); paint(r); if (!r || r.status === 'finished') pl.stop(); return false; }, 20000, 60000);
    cardTimers.push(() => pl.stop());
    return h('div', { class: 'chess-card' }, h('span', { class: 'wvs-ico' }, icon('versus', 24)), h('div', { class: 'grow' }, h('b', {}, 'Wordle versus'), status), btn);
  }

  /** Invitación a Hundir la flota: cómo va la sala y botón para unirse o abrirla. */
  function fleetCard(m) {
    const status = h('small', {}, ''), btn = h('button', { class: 'btn small-btn' }, 'Abrir');
    const paint = (r) => {
      if (!r) { status.textContent = ''; return; }
      const inRoom = r.players.includes(session?.uid);
      status.textContent = (r.status === 'lobby' ? `Sala · ${r.players.length}/2` : r.status === 'playing' ? 'En juego' : 'Terminada') + (r.shots > 1 ? ` · ${r.shots} disparos por turno` : '');
      btn.textContent = r.status === 'lobby' && !inRoom ? (r.players.length >= 2 ? 'Completa' : 'Unirse') : 'Abrir';
      btn.disabled = !inRoom && (r.status !== 'lobby' || r.players.length >= 2);
    };
    const refresh = () => getFRoom(m.game).then(paint).catch(() => {});
    btn.onclick = () => root.append(openFleet({ roomId: m.game, api: fleetApi(m.game), onClose: refresh }));
    const pl = poller(async () => { const r = await getFRoom(m.game); paint(r); if (!r || r.status === 'finished') pl.stop(); return false; }, 20000, 60000);
    cardTimers.push(() => pl.stop());
    return h('div', { class: 'chess-card' }, h('span', { class: 'wvs-ico' }, icon('ship', 24)), h('div', { class: 'grow' }, h('b', {}, 'Hundir la flota'), status), btn);
  }

  const rowsById = new Map();
  let delSince = serverNow();
  const goneContent = (bubble, m) => bubble.replaceChildren(h('span', { class: 'gone' }, 'Mensaje borrado'), h('small', {}, fmt(m.at)));
  function markGone(id) {
    const r = rowsById.get(id);
    if (!r || r.gone) return;
    r.gone = true;
    if (playing?.id === id) stopPlaying();
    goneContent(r.bubble, r.m);
    r.el.querySelectorAll('.reply-btn').forEach((b) => b.remove());
  }
  async function applyDeletions() {
    const r = await chatDeletions(friend.uid, delSince);
    for (const id of r.ids) markGone(id);
    delSince = Math.max(delSince, r.max);
  }

  const makeRow = (m, me) => {
    seen.add(m.id);
    const sender = group && !m.mine ? profs.get(m.from) : null;
    const av = m.mine ? avatar(session?.username || '', me.photo, 32, null, session?.uid) : group ? avatar(sender?.username || '?', sender?.photo || '', 32, null, m.from) : avatar(friend.username, friend.photo, 32, null, friend.uid);
    const quote = m.rq ? h('div', { class: 'quote' }, h('b', {}, who(m.rf)), h('span', {}, m.rq)) : null;
    const replyBtn = h('button', { class: 'reply-btn', 'aria-label': 'Responder', onclick: () => setReply(m) }, icon('reply', 16));
    const delBtn = h('button', { class: 'reply-btn', 'aria-label': 'Borrar', onclick: async () => {
      if (!(await confirmDialog('Borrar mensaje', '', 'Borrar'))) return;
      try { await deleteMessage(friend.uid, m.id, m.kind); markGone(m.id); } catch (e) { toast(e.message || 'No se pudo borrar'); }
    } }, icon('trash', 16));
    const tick = m.mine && !group ? h('span', { class: 'tick' }) : null; // checks de «visto» (solo en los chats entre amigos)
    const bubble = h('div', { class: 'bubble' + (m.mine ? ' mine' : '') }, group && !m.mine ? h('b', { class: 'sender' }, who(m.from)) : null, quote, m.kind === 'audio' ? audioBubble(m) : m.kind === 'image' ? photoBubble(m) : m.kind === 'poly' ? polyCard(m) : m.kind === 'wvs' ? wvsCard(m) : m.kind === 'fleet' ? fleetCard(m) : m.kind === 'chess' ? chessCard(m) : m.text, h('small', {}, fmt(m.at), tick));
    const swipeIco = h('span', { class: 'swipe-ico' }, icon('reply', 20));
    const el = h('div', { class: 'msg-row' + (m.mine ? ' mine' : '') }, swipeIco, ...(m.mine ? [delBtn, replyBtn, bubble, av] : [av, bubble, replyBtn]));
    // deslizar el mensaje hacia la derecha para responderle, como en WhatsApp
    let sx = 0, sy = 0, dx = 0, drag = false, crossed = false;
    const TRIGGER = 56, MAXPULL = 90;
    el.addEventListener('pointerdown', (e) => { if (e.pointerType === 'mouse' && e.button !== 0) return; sx = e.clientX; sy = e.clientY; dx = 0; drag = false; crossed = false; });
    el.addEventListener('pointermove', (e) => {
      if (!sx || rowsById.get(m.id)?.gone) return;
      const mx = e.clientX - sx, my = e.clientY - sy;
      if (!drag) { if (mx > 12 && mx > Math.abs(my) * 1.6) { drag = true; el.setPointerCapture?.(e.pointerId); } else if (Math.abs(my) > 12 || mx < -12) { sx = 0; return; } else return; }
      dx = Math.max(0, Math.min(MAXPULL, mx * 0.85));
      bubble.style.transition = 'none'; bubble.style.transform = `translateX(${dx}px)`;
      swipeIco.style.opacity = String(Math.min(1, dx / TRIGGER)); swipeIco.style.transform = `translateY(-50%) scale(${0.5 + 0.5 * Math.min(1, dx / TRIGGER)})`;
      if (!crossed && dx >= TRIGGER) { crossed = true; navigator.vibrate?.(15); }
    });
    const endSwipe = () => {
      if (drag && dx >= TRIGGER) setReply(m);
      bubble.style.transition = 'transform .18s'; bubble.style.transform = ''; swipeIco.style.opacity = '0'; sx = 0; drag = false;
    };
    ['pointerup', 'pointercancel'].forEach((ev) => el.addEventListener(ev, endSwipe));
    rowsById.set(m.id, { bubble, el, m, gone: false });
    if (m.del) { rowsById.get(m.id).gone = true; goneContent(bubble, m); delBtn.remove(); replyBtn.remove(); }
    return { mine: m.mine, by: m.from, at: m.at, tick, av, el };
  };
  // checks de «visto»: gris (enviado), dos grises (entregado: tu amigo se ha conectado después) y dos azules (leído)
  let receipts = { read: 0, seen: 0 };
  const ONE = '<svg viewBox="0 0 18 11"><path d="M1 6l3.5 3.5L13 1.5"/></svg>', TWO = '<svg viewBox="0 0 18 11"><path d="M1 6l3.5 3.5L11 2"/><path d="M6 9.5L16.5 1.5"/></svg>';
  function paintTicks() {
    for (const r of rows) {
      if (!r.tick || !r.tick.isConnected) continue;
      const st = receiptsOn() && receipts.read >= r.at ? 'read' : receipts.seen >= r.at ? 'seen' : 'sent';
      if (r.tick.dataset.st === st) continue;
      r.tick.dataset.st = st; r.tick.innerHTML = st === 'sent' ? ONE : TWO;
      r.tick.setAttribute('aria-label', st === 'read' ? 'Leído' : st === 'seen' ? 'Entregado' : 'Enviado');
    }
  }
  async function refreshReceipts() { if (group) return; try { receipts = await chatReceipts(friend.uid); paintTicks(); } catch { /* sin red */ } }
  let loads = 0;
  async function load() {
    let changed = false;
    if (loads++ % 3 === 0) await applyDeletions().catch(() => {});
    if (!group && loads % 3 === 1) refreshReceipts();
    const raw = await chatMessages(friend.uid, lastAt);
    if (lastAt === 0 && raw.length < 50) hasMore = false;
    const fresh = raw.filter((m) => !seen.has(m.id));
    if (!fresh.length) return false;
    changed = true;
    const atBottom = listEl.scrollHeight - listEl.scrollTop - listEl.clientHeight < 80 || !seen.size;
    await profsReady; await knowProfs(fresh.flatMap((m) => [m.from, m.rf]));
    const me = await myself;
    for (const m of fresh) { const r = makeRow(m, me); rows.push(r); listEl.append(r.el); }
    if (!firstAt) firstAt = Math.min(...fresh.map((m) => m.at));
    lastAt = Math.max(lastAt, ...fresh.map((m) => m.at));
    refreshAvatars(); paintTicks();
    markRead(friend.uid, lastAt);
    if (!group && document.visibilityState === 'visible' && fresh.some((m) => !m.mine)) sendReadReceipt(friend.uid).catch(() => {}); // has leído lo que te han escrito
    if (atBottom) listEl.scrollTop = listEl.scrollHeight;
    return changed;
  }
  /** Al llegar arriba del todo se cargan los 50 mensajes anteriores: el historial no tiene límite. */
  async function loadOlder() {
    if (!hasMore || loadingOlder || !firstAt) return;
    loadingOlder = true;
    try {
      const raw = await chatOlder(friend.uid, firstAt);
      hasMore = raw.length >= 50;
      const older = raw.filter((m) => !seen.has(m.id));
      if (!older.length) return;
      await profsReady; await knowProfs(older.flatMap((m) => [m.from, m.rf]));
      const me = await myself, before = listEl.scrollHeight, made = older.map((m) => makeRow(m, me));
      listEl.prepend(...made.map((r) => r.el)); rows.unshift(...made);
      firstAt = Math.min(...older.map((m) => m.at));
      refreshAvatars();
      listEl.scrollTop += listEl.scrollHeight - before; // se queda donde estabas leyendo
    } finally { loadingOlder = false; }
  }
  listEl.addEventListener('scroll', () => { if (listEl.scrollTop < 60) loadOlder().catch(() => {}); });

  // El botón de la derecha es el micrófono; en cuanto se escribe algo pasa a ser el de enviar.
  function paintAction() {
    const has = input.value.trim().length > 0;
    actionBtn.replaceChildren(icon(has ? 'send' : 'mic'));
    actionBtn.setAttribute('aria-label', has ? 'Enviar' : 'Grabar audio');
  }
  async function send() {
    const t = input.value.trim();
    if (!t) return;
    input.value = ''; paintAction();
    const quoted = replyTo ? { msg: replyTo, preview: previewOf(replyTo) } : null; setReply(null);
    try { await sendMessage(friend.uid, t, quoted); await load(); listEl.scrollTop = listEl.scrollHeight; }
    catch (e) { input.value = t; paintAction(); toast(e.message || 'No se pudo enviar'); }
  }
  async function beginRec() {
    try { recording = await startRecording(); } catch { toast('Sin permiso de micrófono'); return; }
    normalRow.style.display = 'none'; recRow.style.display = '';
    // onda en directo: cada barra es el volumen de tu voz en ese momento
    try {
      const AC = window.AudioContext || window.webkitAudioContext; ctxAudio = new AC(); analyser = ctxAudio.createAnalyser(); analyser.fftSize = 512;
      ctxAudio.createMediaStreamSource(recording.stream).connect(analyser);
      const buf = new Uint8Array(analyser.fftSize), g = wave.getContext('2d'); bars.length = 0;
      waveTimer = setInterval(() => {
        analyser.getByteTimeDomainData(buf);
        let sum = 0; for (const v of buf) { const x = (v - 128) / 128; sum += x * x; }
        bars.push(Math.min(1, Math.sqrt(sum / buf.length) * 3.2)); if (bars.length > 120) bars.shift();
        const W = wave.width, H = wave.height, bw = 5, gap = 3, n = Math.floor(W / (bw + gap)), shown = bars.slice(-n);
        g.clearRect(0, 0, W, H);
        const col = getComputedStyle(root).getPropertyValue('--accent').trim() || '#f5a9c6';
        shown.forEach((v, i) => { const hh = Math.max(6, v * H), x = W - (shown.length - i) * (bw + gap); g.globalAlpha = 0.35 + 0.65 * v; g.fillStyle = col; g.beginPath(); g.roundRect(x, (H - hh) / 2, bw, hh, 2.5); g.fill(); });
      }, 60);
    } catch { /* sin análisis de volumen: queda solo el contador */ }
    recTimer = setInterval(() => { const ms = Date.now() - recording.startedAt; recTime.textContent = mmss(ms); if (ms >= MAX_AUDIO_MS) finishRec(true); }, 200);
  }
  function resetRec() { clearInterval(waveTimer); ctxAudio?.close().catch(() => {}); ctxAudio = null; clearInterval(recTimer); recording = null; normalRow.style.display = ''; recRow.style.display = 'none'; recTime.textContent = '0:00'; }
  async function finishRec(sendIt) {
    if (!recording) return;
    const r = recording; resetRec();
    const out = await stopRecording(r);
    if (!sendIt || out.dur < 600) return;
    try { await sendAudio(friend.uid, out.blob, out.mime, out.dur); await load(); listEl.scrollTop = listEl.scrollHeight; }
    catch (e) { toast(e.message || 'No se pudo enviar'); }
  }
  function cancelRec() { finishRec(false); }

  actionBtn.onclick = () => (input.value.trim() ? send() : beginRec());
  input.addEventListener('input', paintAction);
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); send(); } });
  paintAction();
  const gameOpen = () => !!document.querySelector('.pomo.poly, .pomo.chess, .pomo.wordle, .propeva');
  const chatPoll = poller(async () => (gameOpen() ? false : load()), 4000, 20000);
  const tick = () => { chatPoll.reset(); return load().catch(() => {}); };
  function close() { chatPoll.stop(); cardTimers.forEach((f) => f()); stopPlaying(); if (recording) finishRec(false); root.remove(); }
  return root;
}

// ───────── tiempos de estudio en la cuenta ─────────
// Cada dispositivo guarda en la nube lo que ha estudiado él (study/{uid}.d[día][dispositivo]) y descarga lo de los demás, así el total
// de cada día es la suma de todos los dispositivos de la cuenta y vincular dos veces no duplica nada.

const studyDevice = () => { let d = localStorage.getItem('ev.studyDev'); if (!d) { d = uid().replace(/-/g, '').slice(0, 12); localStorage.setItem('ev.studyDev', d); } return d; };
const studyPushed = new Map();
async function pushStudy(force) {
  const me = (await live()).uid, dev = studyDevice();
  const days = Object.entries(studyLog()).filter(([d, ms]) => ms > 0 && (force || studyPushed.get(d) !== ms));
  for (let i = 0; i < days.length; i += 120) {
    const part = days.slice(i, i + 120);
    const fields = { d: { mapValue: { fields: Object.fromEntries(part.map(([d, ms]) => [d, { mapValue: { fields: { [dev]: intV(ms) } } }])) } } };
    await commit({ update: { name: `${DB}/study/${me}`, fields }, updateMask: { fieldPaths: part.map(([d]) => `d.\`${d}\`.\`${dev}\``) } });
    part.forEach(([d, ms]) => studyPushed.set(d, ms));
  }
}

/** Descarga lo estudiado en tus otros dispositivos. */
async function pullStudy() {
  const me = (await live()).uid, dev = studyDevice();
  const doc = (await getAll('study', [me]))[me], out = {};
  for (const [day, v] of Object.entries(doc?.fields?.d?.mapValue?.fields || {})) {
    let sum = 0;
    for (const [k, x] of Object.entries(v.mapValue?.fields || {})) if (k !== dev) sum += Number(x.integerValue || 0);
    if (sum > 0) out[day] = sum;
  }
  setStudyRemote(out);
}

/**
 * Mantiene los tiempos en la cuenta: con la sesión iniciada sube lo nuevo de este dispositivo (la primera vez, todo lo que ya tenía
 * registrado) y baja lo de tus otros dispositivos. Se hace solo, nada hay que pulsar.
 */
async function syncStudy() {
  if (!session) return;
  await pushStudy(false);
  await pullStudy();
}

// ───────── presencia y toques ─────────

/** Latido de presencia: cuándo estuviste por última vez y si ahora mismo estás estudiando. */
export async function heartbeat() { await commit(write(`presence/${(await live()).uid}`, { studying: boolV(studying()) }, { serverTime: 'lastSeen' })); }

export async function poke(uid) {
  const me = (await live()).uid;
  try { await commit(write(`pokes/${uid}_${me}`, { from: str(me), to: str(uid) }, { serverTime: 'at' })); }
  catch (e) { throw e.message.startsWith('Sin permiso') ? new Error('Ya le enviaste un ❤ hace menos de 15 minutos') : e; }
}

let lastShownPoke = -1;

// ───────── documentos entre amigos ─────────

export const MAX_SHARE = 10 * 1024 * 1024, CHUNK = 600000;
let receiver = null;
const receiving = new Set();
export const setReceiver = (fn) => { receiver = fn; };
const intV = (n) => ({ integerValue: String(n) });
const boolV = (b) => ({ booleanValue: b });
const toB64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
const fromB64 = (b) => Uint8Array.from(atob(b), (c) => c.charCodeAt(0));

/** Envía un documento a un amigo, troceado en partes de 600 KB (Firestore admite 1 MB por documento). */
export async function sendPdf(toUid, name, buffer, onProgress = () => {}) {
  const me = (await live()).uid, bytes = new Uint8Array(buffer);
  if (bytes.length > MAX_SHARE) throw new Error('Este documento pesa más de 10 MB y no se puede enviar');
  const chunks = Math.max(1, Math.ceil(bytes.length / CHUNK)), id = uid();
  await commit(write(`shares/${id}`, { from: str(me), to: str(toUid), name: str(name.slice(0, 150)), size: intV(bytes.length), chunks: intV(chunks), ready: boolV(false) }, { serverTime: 'at' }));
  try {
    for (let i = 0; i < chunks; i++) {
      await commit(write(`shares/${id}/parts/${i}`, { data: str(toB64(bytes.subarray(i * CHUNK, (i + 1) * CHUNK))) }));
      onProgress((i + 1) / chunks);
    }
    // Solo ahora se marca como listo, para que el otro no lo baje a medias.
    await commit({ update: { name: `${DB}/shares/${id}`, fields: { ready: boolV(true) } }, updateMask: { fieldPaths: ['ready'] } });
  } catch (e) {
    try { await commit(...Array.from({ length: chunks }, (_, i) => del(`shares/${id}/parts/${i}`)), del(`shares/${id}`)); } catch { /* ya no importa */ }
    throw e;
  }
}

/** Baja los documentos que te han enviado, los entrega a `receiver` y los borra de la nube. */
async function checkShares() {
  if (!receiver) return;
  const me = (await live()).uid;
  const where = { compositeFilter: { op: 'AND', filters: [filter('to', 'EQUAL', str(me)), filter('ready', 'EQUAL', boolV(true))] } };
  // De más antiguo a más nuevo: si te lo mandan dos veces, la última copia es la que se queda.
  for (const d of (await query('shares', where, 5)).sort((a, b) => time(a, 'at') - time(b, 'at'))) {
    const id = idOf(d.name);
    if (receiving.has(id)) continue;
    receiving.add(id);
    try {
      const chunks = Number(d.fields?.chunks?.integerValue || 0), from = text(d, 'from'), name = text(d, 'name') || 'Documento recibido';
      const parts = [];
      for (let i = 0; i < chunks; i += 3) {
        const ids = Array.from({ length: Math.min(3, chunks - i) }, (_, k) => String(i + k));
        const got = await getAll(`shares/${id}/parts`, ids);
        for (const p of ids) { if (!got[p]) throw new Error('Faltan partes del documento'); parts.push(fromB64(text(got[p], 'data'))); }
      }
      const bytes = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let at = 0;
      for (const p of parts) { bytes.set(p, at); at += p.length; }
      const sender = text((await getAll('users', [from]))[from], 'username') || 'un amigo';
      try { await receiver(name, sender, bytes.buffer); }
      finally { try { await commit(...Array.from({ length: chunks }, (_, i) => del(`shares/${id}/parts/${i}`)), del(`shares/${id}`)); } catch { /* se reintenta */ } }
    } finally { receiving.delete(id); }
  }
}

/**
 * «Enviar a un amigo»: elige a quién mandar el documento tal cual lo tienes. `source` = { modified, build }:
 * si tiene cambios (anotaciones, páginas añadidas o eliminadas) `build()` devuelve el documento con ellos; si no, el original.
 */
export function openSend(doc, source) {
  const body = h('div', { class: 'stack' }, h('p', { class: 'dim' }, hasAccess() ? 'Cargando amigos…' : session ? 'Tu cuenta todavía no tiene acceso a Amigos. Abre Amigos para ver el estado de tu solicitud.' : 'Entra primero en Amigos (el botón de las personas de la cabecera) para poder enviar documentos.'));
  const m = modal({ title: `Enviar «${doc.name}»`, content: body, actions: [{ label: 'Cerrar', primary: true }] });
  if (!hasAccess()) return;
  const note = h('p', { class: 'dim small' }, source.modified ? 'Se enviará tal cual lo tienes, con tus anotaciones y cambios (máx. 10 MB).' : 'Se enviará el documento tal cual (máx. 10 MB).');
  overview().then(({ friends }) => {
    if (!friends.length) { body.replaceChildren(h('p', { class: 'dim' }, 'Todavía no tienes amigos a quienes enviárselo.'), note); return; }
    const status = h('p', { class: 'dim small' });
    body.replaceChildren(...friends.map((f) => h('div', { class: 'person' }, avatar(f.profile.username, f.profile.photo, 40), h('span', { class: 'grow' }, f.profile.username),
      h('button', { class: 'text-btn strong', onclick: async (e) => {
        const btns = body.querySelectorAll('button'); btns.forEach((b) => { b.disabled = true; });
        try {
          status.textContent = source.modified ? 'Preparando el documento con tus cambios…' : 'Enviando…';
          await sendPdf(f.profile.uid, doc.name, await source.build(), (p) => { status.textContent = `Enviando… ${Math.round(p * 100)} %`; });
          toast('Enviado a ' + f.profile.username); m.close();
        }
        catch (err) { status.textContent = err.message || 'No se pudo enviar'; status.style.color = '#ff6b6b'; btns.forEach((b) => { b.disabled = false; }); }
      } }, 'Enviar'))), status, note);
  }).catch((e) => { body.replaceChildren(h('p', { class: 'err' }, e.message || 'Sin conexión')); });
}

/** Revisa si alguien te ha mandado un ❤ desde la última vez. La primera vez solo toma nota de los antiguos. */
async function checkPokes() {
  const me = (await live()).uid;
  const docs = await query('pokes', filter('to', 'EQUAL', str(me)));
  const times = docs.map((d) => time(d, 'at'));
  const newest = Math.max(0, ...times);
  if (lastShownPoke < 0) { lastShownPoke = newest; return; }
  const prev = lastShownPoke;
  const fresh = docs.filter((d) => time(d, 'at') > prev).slice(0, 3);
  lastShownPoke = Math.max(lastShownPoke, newest);
  let names = new Map();
  try { names = await profilesOf(fresh.map((d) => text(d, 'from'))); } catch { /* sin nombre */ }
  for (const d of fresh) showHeart(names.get(text(d, 'from'))?.username);
}

/** Un corazón en un sitio cualquiera de la pantalla que desaparece a los 3 segundos. */
// La canción del logo («tiki, tiki, tiki») suena entera cuando llega un corazón. Los navegadores solo dejan sonar un audio
// que se ha «desbloqueado» antes con un toque del usuario, así que se prepara con el primer toque en la app.
const heartSong = new Audio('easter-egg.mp3');
heartSong.preload = 'auto';
// Con los corazones silenciados (Ajustes) la canción no se toca ni para desbloquearla; si luego se vuelve a activar el sonido, se prepara en el siguiente toque.
const heartMutedNow = () => localStorage.getItem('ev.heartMuted') === '1';
let heartUnlocked = false;
document.addEventListener('pointerdown', () => {
  if (heartUnlocked || heartMutedNow()) return;
  heartUnlocked = true;
  heartSong.muted = true;
  heartSong.play().then(() => { heartSong.pause(); heartSong.currentTime = 0; heartSong.muted = false; }).catch(() => { heartSong.muted = false; heartUnlocked = false; });
});

export function showHeart(from) {
  // con «Silenciar el sonido de los corazones» (Ajustes) el corazón sale y vibra pero no suena
  if (!heartMutedNow()) { heartSong.muted = false; heartSong.currentTime = 0; heartSong.play().catch(() => {}); }
  else { heartSong.pause(); heartSong.muted = true; }
  const el = h('div', { class: 'float-heart', style: { left: 12 + Math.random() * 76 + '%', top: 15 + Math.random() * 60 + '%' } }, '❤');
  document.body.append(el);
  navigator.vibrate?.(60);
  setTimeout(() => el.remove(), 3000);
  if (from) {
    // aviso breve con quién te lo ha mandado, el mismo tiempo que dura el corazón
    const pop = h('div', { class: 'heart-pop' }, '❤ ' + from + ' te ha mandado un corazón');
    document.body.append(pop);
    setTimeout(() => pop.remove(), 3000);
  }
}

// ───────── segundo plano de la app: latido y avisos ─────────

let hostTimers = [];
export function startHost() {
  stopHost();
  if (!session) return;
  const visible = () => document.visibilityState === 'visible' && session;
  const beat = () => { if (visible() && hasAccess()) heartbeat().catch(() => {}); };
  const poll = async (first) => {
    if (!visible()) return;
    syncStudy().catch(() => {}); // el tiempo de estudio es de cada cuenta: no depende del acceso a Amigos
    if (first === true || !hasAccess()) { const before = hasAccess(); try { await checkAccess(); } catch { /* sin red: vale lo último que se supo */ } if (!before) beat(); }
    if (!hasAccess()) return;
    checkPokes().catch(() => {}); checkShares().catch(() => {}); checkChats().catch(() => {}); checkAccessRequests().catch(() => {});
  };
  beat(); poll(true);
  hostTimers = [setInterval(beat, 30000), setInterval(poll, 60000)];
}
export function stopHost() { hostTimers.forEach(clearInterval); hostTimers = []; }
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && hasAccess() && hostTimers.length) { heartbeat().catch(() => {}); checkPokes().catch(() => {}); } });

/** «En línea» o «Desconectado hace 5 min»: el último latido de presencia marca cuándo se fue. */
function presence(lastSeen, isStudying = false) {
  if (lastSeen > 0 && Date.now() - lastSeen < ONLINE_MS) return { online: true, text: isStudying ? 'Estudiando' : 'En línea' };
  if (lastSeen <= 0) return { online: false, text: 'Desconectado' };
  const min = Math.max(1, Math.floor((Date.now() - lastSeen) / 60000));
  const ago = min < 60 ? `${min} min` : min < 1440 ? `${Math.floor(min / 60)} h` : min < 2880 ? '1 día' : `${Math.floor(min / 1440)} días`;
  return { online: false, text: `Desconectado hace ${ago}` };
}
const paintPresence = (el, lastSeen, isStudying) => { const p = presence(lastSeen, isStudying); el.textContent = p.text; el.style.color = p.online ? 'var(--accent)' : 'var(--on-dim)'; };

// ───────── pantalla ─────────

/** Foto ampliada en el centro de la pantalla mientras se mantiene pulsado el perfil. */
let zoomEl = null;
function showZoom(name, photo, uid) {
  hideZoom();
  const img = photo ? h('img', { src: 'data:image/jpeg;base64,' + photo, alt: '' }) : null;
  const el = zoomEl = h('div', { class: 'photo-zoom' }, h('div', { class: 'photo-zoom-circle' }, img || h('span', {}, name.slice(0, 1).toUpperCase())));
  document.body.append(el);
  // primero se ve la miniatura y, en cuanto llega, la foto grande (sin pixelar)
  if (img && uid) fullPhoto(uid, photo).then((full) => { if (full && zoomEl === el) img.src = 'data:image/jpeg;base64,' + full; });
}
function hideZoom() { zoomEl?.remove(); zoomEl = null; }

function avatar(name, photo, size = 46, online = null, uid = null) {
  const inner = photo ? h('img', { src: 'data:image/jpeg;base64,' + photo, alt: '', draggable: 'false' }) : h('span', {}, name.slice(0, 1).toUpperCase());
  const el = h('div', { class: 'avatar', style: { width: size + 'px', height: size + 'px', fontSize: size * 0.42 + 'px' } }, inner,
    online === null ? null : h('i', { class: 'dot' + (online ? ' on' : '') }));
  // Mantener pulsado: se ve la foto grande; al soltar desaparece (y ese toque no cuenta como «clic»).
  let timer, held = false;
  el.addEventListener('pointerdown', () => { held = false; clearTimeout(timer); timer = setTimeout(() => { held = true; showZoom(name, photo, uid); }, 380); });
  const end = () => { clearTimeout(timer); if (held) hideZoom(); };
  ['pointerup', 'pointercancel', 'pointerleave'].forEach((ev) => el.addEventListener(ev, end));
  el.addEventListener('contextmenu', (e) => e.preventDefault());
  el.addEventListener('click', (e) => { if (held) { e.stopPropagation(); e.preventDefault(); held = false; } }, true);
  return el;
}

/** Recortar la foto: se arrastra, se pellizca o se usa el deslizador. Devuelve el JPEG de 192×192 en base64 o null. */
function openCrop(file) {
  return new Promise(async (resolve) => {
    let bmp;
    try { bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch { toast('No se pudo leer la imagen'); return resolve(null); }
    const S = 280, base = S / Math.min(bmp.width, bmp.height);
    let zoom = 1, ox = 0, oy = 0;
    const cv = h('canvas', { class: 'crop-canvas', width: S * 2, height: S * 2 });
    cv.style.width = S + 'px'; cv.style.height = S + 'px';
    const g = cv.getContext('2d');
    const range = h('input', { type: 'range', min: 1, max: 6, step: 0.01, value: 1, style: { width: S + 'px' } });
    const clamp = () => {
      const mx = Math.max(0, (bmp.width * base * zoom - S) / 2), my = Math.max(0, (bmp.height * base * zoom - S) / 2);
      ox = Math.min(mx, Math.max(-mx, ox)); oy = Math.min(my, Math.max(-my, oy));
    };
    const draw = () => {
      clamp();
      g.setTransform(2, 0, 0, 2, 0, 0); g.clearRect(0, 0, S, S);
      const w = bmp.width * base * zoom, hh = bmp.height * base * zoom;
      g.drawImage(bmp, (S - w) / 2 + ox, (S - hh) / 2 + oy, w, hh);
      g.fillStyle = 'rgba(0,0,0,0.67)'; g.beginPath(); g.rect(0, 0, S, S); g.arc(S / 2, S / 2, S / 2 - 2, 0, Math.PI * 2); g.fill('evenodd');
      g.strokeStyle = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#F5A9C6';
      g.lineWidth = 2; g.beginPath(); g.arc(S / 2, S / 2, S / 2 - 2, 0, Math.PI * 2); g.stroke();
    };
    range.addEventListener('input', () => { zoom = +range.value; draw(); });
    const ptrs = new Map(); let lastDist = 0;
    cv.addEventListener('pointerdown', (e) => { cv.setPointerCapture(e.pointerId); ptrs.set(e.pointerId, [e.clientX, e.clientY]); lastDist = 0; });
    cv.addEventListener('pointermove', (e) => {
      const prev = ptrs.get(e.pointerId); if (!prev) return;
      ptrs.set(e.pointerId, [e.clientX, e.clientY]);
      if (ptrs.size === 1) { ox += e.clientX - prev[0]; oy += e.clientY - prev[1]; }
      else if (ptrs.size === 2) {
        const [a, b] = [...ptrs.values()], d = Math.hypot(a[0] - b[0], a[1] - b[1]);
        if (lastDist) zoom = Math.min(6, Math.max(1, zoom * d / lastDist));
        lastDist = d; range.value = zoom;
      }
      draw();
    });
    const up = (e) => { ptrs.delete(e.pointerId); lastDist = 0; };
    cv.addEventListener('pointerup', up); cv.addEventListener('pointercancel', up);
    cv.addEventListener('wheel', (e) => { e.preventDefault(); zoom = Math.min(6, Math.max(1, zoom * (e.deltaY < 0 ? 1.08 : 0.92))); range.value = zoom; draw(); }, { passive: false });

    const apply = () => {
      const sc = base * zoom, side = S / sc;
      const cx = bmp.width / 2 - ox / sc, cy = bmp.height / 2 - oy / sc;
      const jpeg = (size, q, max) => {
        const c = document.createElement('canvas'); c.width = c.height = size;
        c.getContext('2d').drawImage(bmp, cx - side / 2, cy - side / 2, side, side, 0, 0, size, size);
        let out;
        do { out = c.toDataURL('image/jpeg', q).split(',')[1]; q -= 0.08; } while (out.length > max && q > 0.3);
        return out;
      };
      // miniatura de 256 px para las listas (< 28.000 caracteres) y foto grande de hasta 800 px (< 140.000) para ampliar
      return { thumb: jpeg(256, 0.82, 28000), full: jpeg(Math.max(256, Math.min(800, Math.round(side))), 0.88, 140000) };
    };
    let result = null;
    modal({
      title: 'Recorta tu foto',
      content: h('div', { class: 'crop-box' }, h('p', { class: 'dim small' }, 'Arrastra y pellizca para encuadrarla'), cv, range),
      actions: [{ label: 'Cancelar' }, { label: 'Aplicar', primary: true, onClick: () => { result = apply(); } }],
      onClose: () => resolve(result),
    });
    draw();
  });
}

export function openSocial(onClose) {
  const body = h('div', { class: 'social-body' });
  const root = h('div', { class: 'pomo social' },
    h('div', { class: 'pomo-top' }, h('button', { class: 'icon-btn', 'aria-label': 'Volver', onclick: () => close() }, icon('back')), h('h1', {}, 'Amigos')),
    body);
  let timers = [], myPhoto = '', ov = null, results = [], query = '';
  const fail = (e) => toast(e.message || 'No se pudo completar');

  function showLogin() {
    let creating = false;
    const email = h('input', { class: 'field', type: 'email', placeholder: 'Correo electrónico', autocomplete: 'email', autocapitalize: 'none', autocorrect: 'off' });
    const user = h('input', { class: 'field', placeholder: 'Nombre de usuario', autocomplete: 'username', autocapitalize: 'none', autocorrect: 'off' });
    const pass = h('input', { class: 'field', type: 'password', placeholder: 'Contraseña', autocomplete: 'current-password' });
    const err = h('p', { class: 'err' }), hint = h('p', { class: 'dim small' });
    const go = h('button', { class: 'btn big' });
    const toggle = h('button', { class: 'text-btn' });
    const forgot = h('button', { class: 'text-btn', onclick: async () => {
      try { await resetPassword(email.value); err.textContent = ''; toast('Te hemos enviado un correo para elegir una contraseña nueva (mira también el spam)', 5000); }
      catch (e) { err.textContent = !email.value.trim() ? 'Escribe arriba tu correo y vuelve a pulsar' : e.message; }
    } }, 'Olvidé mi contraseña');
    const paint = () => {
      go.textContent = creating ? 'Crear cuenta' : 'Entrar';
      toggle.textContent = creating ? 'Ya tengo cuenta' : 'No tengo cuenta: crear una';
      hint.textContent = creating ? 'El nombre de usuario lo ven tus amigos · 3 a 16 letras minúsculas, números o _' : '';
      user.style.display = creating ? '' : 'none';
      forgot.style.display = creating ? 'none' : '';
      pass.autocomplete = creating ? 'new-password' : 'current-password';
    };
    toggle.onclick = () => { creating = !creating; err.textContent = ''; paint(); };
    go.onclick = async () => {
      go.disabled = true; err.textContent = '';
      try {
        await (creating ? signUp(email.value, user.value, pass.value) : signIn(email.value, pass.value));
        try { await checkAccess(); } catch { /* sin red: se vuelve a mirar en la pantalla de espera */ }
        startHost(); route();
        if (window.Notification?.permission === 'default') Notification.requestPermission(); // para avisar de los documentos que te lleguen
      }
      catch (e) { err.textContent = e.message; go.disabled = false; }
    };
    paint();
    body.classList.add('narrow');
    body.replaceChildren(
      h('h2', {}, 'Entra en tu perfil'),
      h('p', { class: 'dim' }, 'Añade amigos, mira quién está en la app y mándales un ❤ cada 15 minutos.'),
      h('p', { class: 'dim small' }, 'El acceso es privado: al crear la cuenta se envía una solicitud y el administrador tiene que aprobarla.'),
      email, user, pass, hint, err, go, forgot, toggle,
      h('p', { class: 'dim small' }, 'Tu correo solo sirve para entrar y recuperar la contraseña: nadie lo ve. En la nube se guardan tu nombre de usuario, tu foto y tu última conexión. Tus documentos NO se suben.'));
  }

  /** Enseña la pantalla que toca: entrar, esperar a que aprueben la cuenta o la lista de amigos. */
  function route() {
    timers.forEach(clearInterval); timers = []; ov = null; results = []; query = '';
    if (!session) return showLogin();
    if (!hasAccess()) return showWaiting();
    showPanel();
    // por si te han quitado el acceso desde la última vez
    checkAccess().then((a) => { if (a !== 'approved' && root.isConnected) route(); }).catch(() => {});
  }
  const leave = () => { stopHost(); signOut(); route(); };

  function showWaiting() {
    const msg = h('p', { class: 'dim' });
    const paint = () => {
      msg.textContent = session?.access === 'rejected' ? 'No se ha aprobado el acceso de esta cuenta a Amigos.'
        : session?.access === 'pending' ? 'Solicitud enviada. El administrador tiene que aprobar tu cuenta; esta pantalla se actualizará sola.' : 'Comprobando tu acceso…';
    };
    const look = async () => {
      if (document.hidden || !session) return;
      try { await checkAccess(); } catch (e) { if (!session?.access) msg.textContent = e.message || 'Sin conexión a internet'; return; }
      if (!root.isConnected || !session) return;
      if (hasAccess()) { startHost(); route(); } else paint();
    };
    paint();
    body.classList.add('narrow');
    body.replaceChildren(h('h2', {}, session.username), msg, h('p', { class: 'dim small' }, 'Mientras tanto puedes usar el resto de la app con normalidad.'),
      h('button', { class: 'text-btn', style: { alignSelf: 'center' }, onclick: leave }, 'Cerrar sesión'));
    timers.push(setInterval(look, 15000));
    look();
  }

  /** Solo administrador: aprobar o rechazar solicitudes y quitar el acceso. */
  function openAccess(onDone) {
    const box = h('div', { class: 'stack' }, h('p', { class: 'dim' }, 'Cargando…'));
    const row = (p, note, ...actions) => h('div', { class: 'person' }, avatar(p.username, p.photo, 42, null, p.uid),
      h('div', { class: 'grow' }, h('div', {}, p.username), note ? h('div', { class: 'small dim' }, note) : null), ...actions);
    const btn = (label, fn, cls = '') => h('button', { class: 'text-btn ' + cls, onclick: async () => {
      box.querySelectorAll('button').forEach((b) => { b.disabled = true; });
      try { await fn(); } catch (e) { fail(e); }
      load();
    } }, label);
    async function load() {
      try {
        const { requests, members } = await accessLists();
        box.replaceChildren(h('h3', {}, 'Solicitudes'),
          ...(requests.length ? requests.map((r) => row(r, r.rejected ? 'Rechazada' : '', r.rejected ? null : btn('Rechazar', () => rejectAccess(r), 'danger'), btn('Aprobar', () => approveAccess(r))))
            : [h('p', { class: 'dim' }, 'No hay solicitudes.')]),
          h('h3', {}, 'Miembros'),
          ...(members.length ? members.map((m) => row(m, '', btn('Quitar acceso', async () => {
            if (await confirmDialog('Quitar acceso', `¿Quitar a ${m.username} el acceso a Amigos?`, 'Quitar')) await revokeAccess(m);
          }, 'danger'))) : [h('p', { class: 'dim' }, 'Aún no has aprobado a nadie.')]));
      } catch (e) { box.replaceChildren(h('p', { class: 'err' }, e.message || 'Sin conexión')); }
    }
    modal({ title: 'Solicitudes y miembros', content: box, actions: [{ label: 'Cerrar', primary: true }], onClose: onDone });
    load();
  }

  function showPanel() {
    body.classList.remove('narrow');
    const me = session;
    const nameEl = h('span', { class: 'strong' }, me.username);
    const renameMe = async () => {
      const v = await promptDialog({ title: 'Cambiar mi nombre', label: 'Nombre de usuario (3 a 16 letras, números o _)', initial: session.username, confirm: 'Guardar' });
      if (v == null || !v.trim()) return;
      try { nameEl.textContent = await changeUsername(v); toast('Nombre cambiado'); } catch (e) { toast(e.message || 'No se pudo cambiar el nombre'); }
    };
    const myAvatar = h('button', { class: 'plain', 'aria-label': 'Cambiar foto' });
    const paintMe = () => myAvatar.replaceChildren(avatar(me.username, myPhoto, 60, null, me.uid));
    paintMe();
    const picker = h('input', { type: 'file', accept: 'image/*', style: { display: 'none' } });
    picker.onchange = async () => {
      if (!picker.files[0]) return;
      try {
        const b = await openCrop(picker.files[0]); picker.value = '';
        if (!b) return;
        await setPhoto(b.thumb, b.full); myPhoto = b.thumb; paintMe();
      } catch (e) { toast(e.message || 'No se pudo cambiar la foto'); }
    };
    myAvatar.onclick = () => picker.click();
    const search_ = h('input', { class: 'field', type: 'search', placeholder: 'Buscar personas por nombre de usuario', autocapitalize: 'none' });
    const resultsEl = h('div', {}), incomingEl = h('div', {}), groupInvitesEl = h('div', {}), friendsEl = h('div', {}), groupsEl = h('div', {});
    const groupChat = (g) => ({ uid: 'g:' + g.id, username: g.name, photo: g.photo, group: g });
    const newGroup = () => {
      if (!ov?.friends.length) { toast('Primero necesitas amigos para crear un grupo'); return; }
      openCreateGroup(ov.friends.map((f) => f.profile), async (id) => { await refresh(); const g = ov?.groups.find((x) => x.id === id); if (g) root.append(openChat(groupChat(g))); });
    };
    let st;
    search_.addEventListener('input', () => {
      clearTimeout(st);
      st = setTimeout(async () => { query = search_.value; try { results = query.trim() ? await search(query) : []; } catch (e) { fail(e); } paintResults(); }, 350);
    });
    const act = (fn) => async () => { try { await fn(); } catch (e) { fail(e); } refresh(); };

    function personRow(p, ...actions) { return h('div', { class: 'person' }, avatar(p.username, p.photo, 42, null, p.uid), h('span', { class: 'grow' }, p.username), ...actions); }
    function paintResults() {
      resultsEl.replaceChildren(...results.map((p) => {
        const isFriend = ov?.friends.some((f) => f.profile.uid === p.uid), pending = ov?.outgoing.has(p.uid), incoming = ov?.incoming.some((i) => i.uid === p.uid);
        return personRow(p,
          isFriend ? h('span', { class: 'dim' }, 'Amigos') : pending ? h('span', { class: 'dim' }, 'Enviada')
            : incoming ? h('button', { class: 'text-btn', onclick: act(() => accept(p.uid)) }, 'Aceptar')
              : h('button', { class: 'icon-btn accent', 'aria-label': 'Añadir', onclick: act(async () => { await request(p.uid); toast('Solicitud enviada a ' + p.username); }) }, icon('userPlus')));
      }), ...(query.trim() && !results.length ? [h('p', { class: 'dim small' }, 'Nadie con ese nombre')] : []));
    }
    function paintLists() {
      if (!ov) { friendsEl.replaceChildren(h('p', { class: 'dim' }, 'Cargando…')); return; }
      groupInvitesEl.replaceChildren(...(ov.groupInvites?.length ? [h('h3', {}, 'Invitaciones a grupos'), ...ov.groupInvites.map((g) => h('div', { class: 'person' }, avatar(g.name, g.photo, 42, null, 'g:' + g.id),
        h('div', { class: 'grow' }, h('div', {}, g.name), h('div', { class: 'small dim' }, `${g.ownerName} te invita`)),
        h('button', { class: 'icon-btn', style: { color: 'var(--accent)' }, 'aria-label': 'Aceptar', onclick: act(() => acceptGroup(g.id)) }, icon('check')),
        h('button', { class: 'icon-btn', 'aria-label': 'Rechazar', onclick: act(() => declineGroup(g.id)) }, icon('close'))))] : []));
      groupsEl.replaceChildren(h('div', { class: 'group-sep' }, h('h3', {}, 'Mis grupos'), h('button', { class: 'text-btn', onclick: newGroup }, icon('plus', 18), ' Nuevo grupo')),
        ...(ov.groups?.length ? ov.groups.map((g) => h('div', { class: 'person group-row', onclick: (e) => { if (e.target.closest('.chat-btn')) return; root.append(openChat(groupChat(g))); } },
          avatar(g.name, g.photo, 46, null, 'g:' + g.id), h('div', { class: 'grow' }, h('div', {}, g.name), h('div', { class: 'small dim' }, `Grupo · ${g.members.length} miembro${g.members.length === 1 ? '' : 's'}`)),
          h('button', { class: 'icon-btn chat-btn', 'aria-label': 'Chat del grupo', onclick: () => root.append(openChat(groupChat(g))) }, icon('chat'), unread.get('g:' + g.id) ? h('i', { class: 'badge' }) : null)))
          : [h('p', { class: 'dim small' }, 'Crea un grupo con tus amigos para chatear todos juntos.')]));
      incomingEl.replaceChildren(...(ov.incoming.length ? [h('h3', {}, 'Solicitudes'), ...ov.incoming.map((p) => personRow(p,
        h('button', { class: 'icon-btn', style: { color: 'var(--accent)' }, 'aria-label': 'Aceptar', onclick: act(() => accept(p.uid)) }, icon('check')),
        h('button', { class: 'icon-btn', 'aria-label': 'Rechazar', onclick: act(() => decline(p.uid)) }, icon('close'))))] : []));
      friendsEl.replaceChildren(h('h3', {}, 'Mis amigos'), ...(ov.friends.length ? ov.friends.map((f) => {
        const online = f.lastSeen > 0 && Date.now() - f.lastSeen < ONLINE_MS;
        const wait = f.lastPokeAt + COOLDOWN_MS + 2000 - Date.now();
        const mm = Math.max(0, Math.ceil(wait / 1000));
        return h('div', { class: 'person', 'data-uid': f.profile.uid }, avatar(f.profile.username, f.profile.photo, 46, online, f.profile.uid),
          h('div', { class: 'grow' }, h('div', {}, f.profile.username), h('div', { class: 'small seen', 'data-ts': f.lastSeen, 'data-st': f.studying ? 1 : 0, style: { color: online ? 'var(--accent)' : 'var(--on-dim)' } }, presence(f.lastSeen, f.studying).text)),
          h('span', { class: 'dim small cd', 'data-until': f.lastPokeAt + COOLDOWN_MS + 2000 }, wait > 0 ? `${Math.floor(mm / 60)}:${String(mm % 60).padStart(2, '0')}` : ''),
          h('button', { class: 'icon-btn chat-btn', 'aria-label': 'Chat', onclick: (e) => { e.currentTarget.querySelector('.badge')?.remove(); root.append(openChat(f.profile)); } }, icon('chat'), unread.get(f.profile.uid) ? h('i', { class: 'badge' }) : null),
          h('button', { class: 'icon-btn heart', disabled: wait > 0, 'aria-label': 'Mandar un corazón', onclick: act(async () => { await poke(f.profile.uid); toast('❤ enviado a ' + f.profile.username); }) }, icon('heart')),
          h('button', { class: 'icon-btn', 'aria-label': 'Eliminar amigo', onclick: async () => { if (await confirmDialog('Eliminar amigo', `¿Dejar de ser amigo de ${f.profile.username}? Dejaréis de veros en línea y de mandaros corazones.`, 'Eliminar')) act(() => removeFriend(f.profile.uid))(); } }, icon('userMinus')));
      }) : [h('p', { class: 'dim' }, 'Todavía no tienes amigos. Búscalos arriba por su nombre de usuario.')]));
    }
    // solo la ve el administrador
    const accessEl = h('div', {});
    const paintAccess = () => accessEl.replaceChildren(...(isAdmin() ? [h('button', { class: 'text-btn', onclick: () => openAccess(paintAccess) }, icon('people', 18), ' Solicitudes y miembros' + (accessRequests ? ` (${accessRequests})` : ''))] : []));
    async function refresh() {
      if (isAdmin()) checkAccessRequests().then(paintAccess).catch(() => {});
      try { ov = await overview(); } catch (e) { if (!ov) fail(e); } paintLists(); paintResults();
    }

    body.replaceChildren(
      h('div', { class: 'me-card' },
        h('div', { class: 'me-top' }, myAvatar,
          h('div', { class: 'grow me-name' }, nameEl, h('button', { class: 'icon-btn', 'aria-label': 'Cambiar mi nombre', title: 'Cambiar mi nombre', onclick: renameMe }, icon('pen', 18))),
          h('button', { class: 'text-btn', onclick: leave }, 'Salir')),
        h('div', { class: 'dim small me-hint' }, 'Toca la foto para cambiarla o mantén pulsado para verla'), picker),
      accessEl, search_, resultsEl, incomingEl, groupInvitesEl, friendsEl, groupsEl);
    myProfile().then((p) => { myPhoto = p.photo; paintMe(); }).catch(() => {});
    paintLists(); paintAccess(); refresh();
    onGroupsChanged = () => refresh();
    timers.push(setInterval(() => { if (!document.hidden) refresh(); }, 45000));
    // cuenta atrás de los corazones
    timers.push(setInterval(() => root.querySelectorAll('.seen').forEach((el) => paintPresence(el, Number(el.dataset.ts), el.dataset.st === '1')), 5000));
    timers.push(setInterval(() => root.querySelectorAll('.cd').forEach((el) => {
      const left = Math.ceil((Number(el.dataset.until) - Date.now()) / 1000);
      el.textContent = left > 0 ? `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}` : '';
      const b = el.nextElementSibling; if (b && left <= 0) b.disabled = false;
    }), 1000));
  }

  function close() { timers.forEach(clearInterval); onGroupsChanged = null; root.remove(); onClose?.(); }
  route();
  return root;
}
