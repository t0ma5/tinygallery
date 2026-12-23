// The owner panel of a site with several clients (README, "Owner panel"): each client's status, storage limit,
// prices and bills. Its API is functions/api/owner; env here is the one withOwner makes (lib/clients.js):
// OWNER_DB, and CLIENTS as a list of { id, host, name, billing, DB }.
//
// Data goes one way. OWNER_DB holds the truth. What a client's own site needs of it is PUBLISHED into that
// client's database as one settings row, 'owner': JSON { version, status, limit, billing: { rates }, bills }.
// The client's code reads only its own database (lib/util.js, published) and never writes that row.
// Every change is written to OWNER_DB first, with the client's version one higher, and published after. When
// publishing fails the answer says so, and the next load of the panel publishes again: each client's read
// batch starts with the publish statement, which does nothing unless its version is higher than the one there.
import { billingConfig, billingDefaults, billingMonths, dayOf } from './billing.js';
import { randomToken, sha256Hex } from './util.js';

// The free plan allows 50 database calls per request. Loading the panel makes one batch per client, plus up
// to 4 of its own (session, the owner's data, new clients, new bills): 40 clients leave 6 calls for publishing
// straight after new bills were made. What does not fit is published by the next load.
export const MAX_CLIENTS = 40;
const CALLS = 50;

const GB = 1e9;
const INVITE_DAYS = 7;
const ENTRY_SECONDS = 60;
const STATUSES = ['active', 'paused', 'closed'];

const UPSERT = 'ON CONFLICT(key) DO UPDATE SET value = excluded.value';

class Refused extends Error {
	constructor(message, status = 400) {
		super(message);
		this.status = status;
	}
}
export const isRefused = e => e instanceof Refused;

const parse = (text, fallback) => { try { return JSON.parse(text) ?? fallback; } catch { return fallback; } };

/* Publishing */

const billOut = b => ({
	month: b.month, gb: b.gb, peak_bytes: b.peak_bytes, per_gb: b.per_gb, vat: b.vat, net: b.net, tax: b.tax, total: b.total,
	paid: b.paid_at != null,
});

// What goes into the client's database. row: its row in OWNER_DB; bills: its bills, oldest first.
export const publication = (row, bills) => JSON.stringify({
	version: row.version,
	status: row.status,
	limit: row.limit_bytes,
	billing: { rates: parse(row.rates, []) },
	bills: bills.map(billOut),
});

// An older version never replaces a newer one: the guard is in the statement, so it holds whatever order two
// requests arrive in. Changes no row when the client already has this version or a later one.
const publishStatement = (db, row, bills) => db.prepare(`INSERT INTO settings (key, value) VALUES ('owner', ?1)
	ON CONFLICT(key) DO UPDATE SET value = excluded.value
	WHERE json_extract(excluded.value, '$.version') > COALESCE(json_extract(settings.value, '$.version'), 0)`).bind(publication(row, bills));

// { published: true }, or { published: false, error } with words for the panel. Never throws.
async function publish(client, row, bills) {
	if (!client) return { published: false, error: 'This client is not connected (not in CLIENTS), so its site was not told.' };
	if (!client.DB) return { published: false, error: 'This client has no database binding, so its site was not told.' };
	try {
		const [done, now] = await client.DB.batch([
			publishStatement(client.DB, row, bills),
			client.DB.prepare("SELECT json_extract(value, '$.version') AS version FROM settings WHERE key = 'owner'"),
		]);
		const there = now.results[0]?.version ?? 0;
		if (!done.meta.changes && there !== row.version) {
			return { published: false, error: `The client's database holds a newer version (${there}) than the owner database (${row.version}). Nothing was overwritten.` };
		}
		return { published: true };
	} catch (e) {
		console.error(`owner: publishing to ${client.id} failed:`, e);
		return { published: false, error: 'Saved, but the client\'s database could not be reached: its site still has the old settings. Loading the panel tries again.' };
	}
}

/* Billing of one client: its own BILLING (in CLIENTS) or the deployment's gives the time zone and the default
   VAT, the owner's rates give the prices. */

const billingEnv = (env, client) => ({ CLIENT_ID: client?.id || '-', BILLING: client?.billing ?? env.BILLING });
const configOf = (env, client, rates) => billingConfig(billingEnv(env, client), { billing: { rates } });
const todayOf = (env, client) => dayOf(billingEnv(env, client));

// The rates a client starts with: those of its BILLING, without anything else that may be written there.
function firstRates(env, client) {
	const config = billingConfig(billingEnv(env, client));
	return (config?.rates || []).map(r => ({ from: r.from, per_gb: Number(r.per_gb), ...(r.vat == null ? {} : { vat: Number(r.vat) }) }));
}

// Sums of stored cents per calendar year, newest first: [{ year, total, paid, unpaid }].
export function yearTotals(bills) {
	const years = new Map();
	for (const b of bills) {
		const y = years.get(b.month.slice(0, 4)) || { year: b.month.slice(0, 4), total: 0, paid: 0, unpaid: 0 };
		y.total += b.total;
		y[b.paid_at != null ? 'paid' : 'unpaid'] += b.total;
		years.set(y.year, y);
	}
	return [...years.values()].sort((a, b) => b.year.localeCompare(a.year));
}

/* Loading the panel */

// One batch in the client's database: publish what OWNER_DB says (a no-op when it is there already), then read
// what the list shows. Days only from the last one before the first month without a bill: older ones are billed.
async function readClient(client, row, bills) {
	if (!client.DB) return { error: `No database binding for this client (${client.id}).` };
	const billed = bills.at(-1)?.month;
	try {
		const [, settings, photos, days] = await client.DB.batch([
			publishStatement(client.DB, row, bills),
			// Never the password hash or an invite's token hash: only that there is one, and until when.
			client.DB.prepare(`SELECT key, CASE key WHEN 'admin_password' THEN '1'
					WHEN 'invite' THEN json_extract(value, '$.expires') WHEN 'owner' THEN json_extract(value, '$.version') ELSE value END AS value
				FROM settings WHERE key IN ('storage', 'admin_password', 'invite', 'last_login', 'owner', 'site_name')`),
			client.DB.prepare('SELECT COALESCE(SUM(photo_count), 0) AS n FROM albums'),
			client.DB.prepare(`SELECT day, bytes, closing FROM storage_days
				WHERE day >= COALESCE((SELECT MAX(day) FROM storage_days WHERE day <= ?1), '') ORDER BY day`).bind(billed ? `${billed}-31` : ''),
		]);
		const value = k => settings.results.find(r => r.key === k)?.value ?? null;
		const storage = parse(value('storage'), null);
		return {
			site_name: value('site_name'),
			storage: storage?.checked ? { bytes: storage.bytes, checked: storage.checked } : null,
			photos: photos.results[0].n,
			has_password: value('admin_password') !== null,
			invite_expires: Number(value('invite')) > Date.now() ? Number(value('invite')) : null,
			last_login: Number(value('last_login')) || null,
			published: Number(value('owner')) || 0,
			days: days.results,
		};
	} catch (e) {
		console.error(`owner: reading ${client.id} failed:`, e);
		return { error: 'This client\'s database could not be read.' };
	}
}

// Bills for the finished months that have a known size and no bill yet. Only months after the last bill, so a
// bill is never made for a month that an earlier load left out for having no size.
function newBills(env, client, row, bills, days) {
	const config = configOf(env, client, parse(row.rates, []));
	if (!config) return [];
	const last = bills.at(-1)?.month || '';
	return billingMonths(config, days, todayOf(env, client))
		.filter(m => !m.current && m.peak && m.month > last)
		.map(m => ({ client_id: row.id, month: m.month, gb: m.gb, peak_bytes: m.peak.bytes, per_gb: Number(m.per_gb), vat: m.vat, net: m.net, tax: m.tax, total: m.total }));
}

const readAll = db => [
	db.prepare('SELECT id, status, limit_bytes, rates, version, note, created_at FROM clients ORDER BY id'),
	db.prepare('SELECT client_id, month, gb, peak_bytes, per_gb, vat, net, tax, total, paid_at FROM bills ORDER BY month'),
];

// GET state: everything the panel shows.
export async function panel(env) {
	const db = env.OWNER_DB;
	let calls = 2; // the session check and the read below
	let [rows, bills, log] = await db.batch([...readAll(db), db.prepare('SELECT at, client_id, action, detail FROM log ORDER BY id DESC LIMIT 50')]);
	const index = () => {
		const byId = new Map(rows.results.map(r => [r.id, r]));
		const billsOf = id => bills.results.filter(b => b.client_id === id);
		return { byId, billsOf };
	};
	let { byId, billsOf } = index();

	// Clients the panel sees for the first time: active, no limit, the prices of their BILLING.
	const fresh = env.CLIENTS.filter(c => !byId.has(c.id));
	if (fresh.length) {
		calls++;
		const now = Date.now();
		const done = await db.batch([
			...fresh.map(c => db.prepare('INSERT OR IGNORE INTO clients (id, rates) VALUES (?, ?)').bind(c.id, JSON.stringify(firstRates(env, c)))),
			...fresh.map(c => db.prepare("INSERT INTO log (at, client_id, action, detail) VALUES (?, ?, 'new client', ?)").bind(now, c.id, c.host)),
			...readAll(db),
		]);
		[rows, bills] = done.slice(-2);
		({ byId, billsOf } = index());
	}

	// One batch per client, all at once. Past MAX_CLIENTS the rest are listed without their figures.
	const listed = env.CLIENTS.slice(0, MAX_CLIENTS);
	calls += listed.length;
	const reads = await Promise.all(listed.map(c => readClient(c, byId.get(c.id), billsOf(c.id))));

	const added = listed.flatMap((c, i) => (reads[i].error ? [] : newBills(env, c, byId.get(c.id), billsOf(c.id), reads[i].days)));
	if (added.length) {
		calls++;
		const ids = JSON.stringify([...new Set(added.map(b => b.client_id))]);
		const done = await db.batch([
			...added.map(b => db.prepare(`INSERT OR IGNORE INTO bills (client_id, month, gb, peak_bytes, per_gb, vat, net, tax, total)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(b.client_id, b.month, b.gb, b.peak_bytes, b.per_gb, b.vat, b.net, b.tax, b.total)),
			db.prepare('UPDATE clients SET version = version + 1 WHERE id IN (SELECT value FROM json_each(?))').bind(ids),
			...readAll(db),
		]);
		[rows, bills] = done.slice(-2);
		({ byId, billsOf } = index());
	}

	// Whatever a client's database does not have yet (new bills just now): published at once while calls are
	// left, the rest by the next load.
	const behind = listed.map((c, i) => ({ c, i })).filter(({ c, i }) => !reads[i].error && byId.get(c.id).version > reads[i].published);
	const atOnce = behind.splice(0, Math.max(0, CALLS - calls));
	const unpublished = new Map(behind.map(({ c }) => [c.id, 'Not published yet: reload the panel.']));
	await Promise.all(atOnce.map(async ({ c }) => {
		const r = await publish(c, byId.get(c.id), billsOf(c.id));
		if (!r.published) unpublished.set(c.id, r.error);
	}));
	// A client whose database holds a later version than OWNER_DB (an older OWNER_DB was restored, say).
	listed.forEach((c, i) => {
		if (!reads[i].error && reads[i].published > byId.get(c.id).version) {
			unpublished.set(c.id, `The client's database holds a newer version (${reads[i].published}) than the owner database (${byId.get(c.id).version}). Nothing is overwritten.`);
		}
	});

	const describe = (row, client, read) => {
		const own = billsOf(row.id);
		const rates = parse(row.rates, []);
		const today = todayOf(env, client);
		const config = configOf(env, client, rates);
		const rate = config?.rates.filter(r => r.from <= today.slice(0, 7)).at(-1);
		return {
			id: row.id, status: row.status, limit_bytes: row.limit_bytes, rates, note: row.note, version: row.version,
			month: today.slice(0, 7),
			timezone: billingDefaults(billingEnv(env, client)).timezone,
			default_vat: billingDefaults(billingEnv(env, client)).vat,
			price: rate ? { per_gb: Number(rate.per_gb), vat: rate.vat == null ? config.vat : Number(rate.vat) } : null,
			bills: own.map(b => ({ ...billOut(b), paid_at: b.paid_at })),
			unpaid: own.reduce((sum, b) => sum + (b.paid_at == null ? b.total : 0), 0),
			years: yearTotals(own),
			...(client ? { connected: true, host: client.host, name: read?.site_name || client.name || client.id } : { connected: false, name: row.id }),
			...(read?.error ? { error: read.error } : read ? {
				storage: read.storage, photos: read.photos, has_password: read.has_password, invite_expires: read.invite_expires, last_login: read.last_login,
			} : {}),
			...(unpublished.has(row.id) ? { unpublished: unpublished.get(row.id) } : {}),
		};
	};
	const known = new Set(env.CLIENTS.map(c => c.id));
	const over = env.CLIENTS.length > MAX_CLIENTS;
	return {
		clients: [
			...env.CLIENTS.map((c, i) => describe(byId.get(c.id), c, i < MAX_CLIENTS ? reads[i]
				: { error: `Not loaded: the panel reads at most ${MAX_CLIENTS} clients in one go.` })),
			// Clients that were taken out of CLIENTS keep their row and their bills.
			...rows.results.filter(r => !known.has(r.id)).map(r => describe(r, null, null)),
		],
		years: yearTotals(bills.results),
		log: log.results,
		max_clients: MAX_CLIENTS,
		...(over ? { over: `There are ${env.CLIENTS.length} clients, and the panel can read ${MAX_CLIENTS} in one go on the free plan. The others are listed without their figures and get no new bills.` } : {}),
	};
}

/* Changes to one client */

// A change: reads the client's row, lets `make` turn it into what to write, writes it with the version one up
// and a log line, and publishes. make(row, client) answers { set: { column: value }, log: [action, detail],
// also: [more statements] } or throws Refused. The write only happens if nobody changed the row meanwhile.
async function change(env, id, make) {
	const db = env.OWNER_DB;
	const client = env.CLIENTS.find(c => c.id === id) || null;
	const row = await db.prepare('SELECT id, status, limit_bytes, rates, version, note FROM clients WHERE id = ?').bind(id).first();
	if (!row) throw new Refused('No such client', 404);
	const { set = {}, log, also = [] } = await make(row, client);
	const columns = Object.keys(set);
	const done = await db.batch([
		db.prepare(`UPDATE clients SET ${columns.map(c => `${c} = ?`).join(', ')}${columns.length ? ', ' : ''}version = version + 1
			WHERE id = ? AND version = ?`).bind(...columns.map(c => set[c]), id, row.version),
		...also.map(s => s(db)),
		db.prepare('INSERT INTO log (at, client_id, action, detail) SELECT ?1, ?2, ?3, ?4 WHERE (SELECT version FROM clients WHERE id = ?2) = ?5')
			.bind(Date.now(), id, log[0], log[1], row.version + 1),
		db.prepare('SELECT id, status, limit_bytes, rates, version, note FROM clients WHERE id = ?').bind(id),
		db.prepare('SELECT client_id, month, gb, peak_bytes, per_gb, vat, net, tax, total, paid_at FROM bills WHERE client_id = ? ORDER BY month').bind(id),
	]);
	if (!done[0].meta.changes) throw new Refused('This client was changed at the same moment by another request. Reload and try again.', 409);
	const after = done.at(-2).results[0];
	return { ok: true, ...(await publish(client, after, done.at(-1).results)) };
}

const gbText = bytes => `${bytes / GB} GB`;

// PATCH { status?, limit_gb?, note? }
export function updateClient(env, id, body) {
	return change(env, id, row => {
		const set = {};
		const said = [];
		if ('status' in body) {
			if (!STATUSES.includes(body.status)) throw new Refused('Status must be active, paused or closed');
			set.status = body.status;
			if (body.status !== row.status) said.push(`status ${row.status} to ${body.status}`);
		}
		if ('limit_gb' in body) {
			const none = body.limit_gb === null || body.limit_gb === '';
			const gb = Number(body.limit_gb);
			if (!none && !(gb > 0 && gb <= 100000)) throw new Refused('The storage limit is a number of GB above 0, or empty for none');
			set.limit_bytes = none ? null : Math.round(gb * GB);
			if (set.limit_bytes !== row.limit_bytes) said.push(set.limit_bytes ? `storage limit ${gbText(set.limit_bytes)}` : 'no storage limit');
		}
		if ('note' in body) {
			if (typeof body.note !== 'string' || body.note.length > 500) throw new Refused('The note can be up to 500 characters');
			set.note = body.note.trim();
			if (set.note !== row.note) said.push('note');
		}
		if (!Object.keys(set).length) throw new Refused('Nothing to change');
		return { set, log: ['settings', said.join(', ') || 'no change'] };
	});
}

const validMonth = m => typeof m === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(m);
const inRange = v => typeof v === 'number' && v >= 0 && v <= 100;
// The bill works with 4 decimals of the price and 1 of the VAT (price in lib/billing.js): more would be shown
// here but not billed.
const decimals = (v, n) => Number(v.toFixed(n)) === v;

// PUT rates { from, per_gb, vat? }: a new price, or another one for a month that already has one. Only for
// the current month or a later one: months that are over keep the price they were billed at.
export function setRate(env, id, body) {
	return change(env, id, (row, client) => {
		const { from } = body;
		const perGb = Number(body.per_gb);
		const vat = body.vat === null || body.vat === undefined || body.vat === '' ? null : Number(body.vat);
		if (!validMonth(from)) throw new Refused('The month must look like 2027-01');
		if (from < todayOf(env, client).slice(0, 7)) throw new Refused('A price can start in the current month or later, not in a month that is over');
		if (body.per_gb === '' || body.per_gb === null || !inRange(perGb)) throw new Refused('The price per GB must be between 0 and 100');
		if (vat !== null && !inRange(vat)) throw new Refused('VAT must be between 0 and 100 percent');
		if (!decimals(perGb, 4)) throw new Refused('The price per GB can have up to 4 decimals');
		if (vat !== null && !decimals(vat, 1)) throw new Refused('VAT can have 1 decimal');
		const rates = parse(row.rates, []).filter(r => r.from !== from);
		rates.push({ from, per_gb: perGb, ...(vat === null ? {} : { vat }) });
		rates.sort((a, b) => a.from.localeCompare(b.from));
		return { set: { rates: JSON.stringify(rates) }, log: ['price', `from ${from}: ${perGb} per GB${vat === null ? '' : `, VAT ${vat}%`}`] };
	});
}

// DELETE rates/<from>: only a price that has not started yet.
export function removeRate(env, id, from) {
	return change(env, id, (row, client) => {
		const rates = parse(row.rates, []);
		if (!rates.some(r => r.from === from)) throw new Refused('No such price', 404);
		if (from <= todayOf(env, client).slice(0, 7)) throw new Refused('Only a price that starts in a coming month can be removed');
		return { set: { rates: JSON.stringify(rates.filter(r => r.from !== from)) }, log: ['price', `removed the one from ${from}`] };
	});
}

// PUT bills/<month> { paid }
export function markBill(env, id, month, paid) {
	return change(env, id, async row => {
		const bill = await env.OWNER_DB.prepare('SELECT paid_at FROM bills WHERE client_id = ? AND month = ?').bind(id, month).first();
		if (!bill) throw new Refused('No such bill', 404);
		return {
			// Like the log line: only if the version went up in this batch.
			also: [db => db.prepare(`UPDATE bills SET paid_at = ?1 WHERE client_id = ?2 AND month = ?3
				AND (SELECT version FROM clients WHERE id = ?2) = ?4`).bind(paid ? bill.paid_at ?? Date.now() : null, id, month, row.version + 1)],
			log: [paid ? 'paid' : 'unpaid', month],
		};
	});
}

/* Invites and "Open as client": written straight into the client's database, as scripts/invite.mjs does. Only
   the SHA-256 of a token is stored; the token is in the answer once and nowhere else, not in the log either. */

function connected(env, id) {
	const client = env.CLIENTS.find(c => c.id === id);
	if (!client) throw new Refused('This client is not connected (not in CLIENTS)', 409);
	if (!client.DB) throw new Refused('This client has no database binding', 409);
	return client;
}

const logLine = (env, id, action, detail = null) =>
	env.OWNER_DB.prepare('INSERT INTO log (at, client_id, action, detail) VALUES (?, ?, ?, ?)').bind(Date.now(), id, action, detail).run();

async function writeToken(env, client, key, expires) {
	const token = randomToken(32);
	try {
		await client.DB.prepare(`INSERT INTO settings (key, value) VALUES (?, ?) ${UPSERT}`)
			.bind(key, JSON.stringify({ hash: await sha256Hex(token), expires })).run();
	} catch (e) {
		console.error(`owner: writing to ${client.id} failed:`, e);
		throw new Refused('This client\'s database could not be reached', 502);
	}
	return token;
}

// POST invite: a new invite link, which replaces an open one.
export async function makeInvite(env, id) {
	const client = connected(env, id);
	const expires = Date.now() + INVITE_DAYS * 86400 * 1000;
	const token = await writeToken(env, client, 'invite', expires);
	await logLine(env, id, 'invite', 'new invite link');
	return { link: `https://${client.host}/admin#invite=${token}`, expires };
}

// DELETE invite
export async function cancelInvite(env, id) {
	const client = connected(env, id);
	try {
		await client.DB.prepare("DELETE FROM settings WHERE key = 'invite'").run();
	} catch (e) {
		console.error(`owner: writing to ${client.id} failed:`, e);
		throw new Refused('This client\'s database could not be reached', 502);
	}
	await logLine(env, id, 'invite', 'cancelled');
	return { ok: true };
}

// POST entry: the address that lets the owner into the client's admin, once, within a minute.
export async function makeEntry(env, id) {
	const client = connected(env, id);
	// Logged first: without its log line there is no way in.
	await logLine(env, id, 'open as client');
	const token = await writeToken(env, client, 'owner_entry', Date.now() + ENTRY_SECONDS * 1000);
	return { url: `https://${client.host}/admin#owner=${token}` };
}

export const logLogin = env => logLine(env, null, 'login');
export const logLogoutAll = env => logLine(env, null, 'log out on all devices');
