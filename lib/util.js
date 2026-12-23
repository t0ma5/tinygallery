const enc = new TextEncoder();

export const json = (data, status = 200, headers = {}) =>
	new Response(JSON.stringify(data), {
		status,
		headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
	});

export const fail = (error, status = 400) => json({ error }, status);

export const notFound = () => fail('Not found', 404);

const B62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

// Unbiased base62 token from crypto random bytes.
export function randomToken(length) {
	let out = '';
	while (out.length < length) {
		for (const b of crypto.getRandomValues(new Uint8Array(length))) {
			if (b < 248 && out.length < length) out += B62[b % 62];
		}
	}
	return out;
}

// Letters that accent stripping leaves alone, and Cyrillic and Greek, spelled in Latin letters for the address.
const LATIN = {
	ß: 'ss', æ: 'ae', ø: 'o', œ: 'oe', đ: 'd', ð: 'd', þ: 'th', ł: 'l', ı: 'i',
	а: 'a', б: 'b', в: 'v', г: 'g', ґ: 'g', д: 'd', е: 'e', ё: 'e', є: 'ye', ж: 'zh', з: 'z', и: 'i', і: 'i', ї: 'yi',
	й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'kh',
	ц: 'ts', ч: 'ch', ш: 'sh', щ: 'shch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
	α: 'a', β: 'v', γ: 'g', δ: 'd', ε: 'e', ζ: 'z', η: 'i', θ: 'th', ι: 'i', κ: 'k', λ: 'l', μ: 'm', ν: 'n',
	ξ: 'x', ο: 'o', π: 'p', ρ: 'r', σ: 's', ς: 's', τ: 't', υ: 'y', φ: 'f', χ: 'ch', ψ: 'ps', ω: 'o',
};

// Other scripts (Chinese, Arabic...) fall back to "album", "album-2" and so on.
export function slugify(title) {
	const s = title
		.toLowerCase()
		.replace(/[^\x00-\x7f]/g, c => LATIN[c] ?? c)
		.normalize('NFD')
		.replace(/[\u0300-\u036f]/g, '')
		// Again for accented Greek (\u03ae), which matches the table only without its accent.
		.replace(/[^\x00-\x7f]/g, c => LATIN[c] ?? c)
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 60);
	return s || 'album';
}

const b64url = buf =>
	btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function sha256(text) {
	return b64url(await crypto.subtle.digest('SHA-256', enc.encode(text)));
}

// In hex, as scripts/invite.mjs stores the hash of an invite token.
export async function sha256Hex(text) {
	return [...new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(text)))].map(b => b.toString(16).padStart(2, '0')).join('');
}

const HMAC = { name: 'HMAC', hash: 'SHA-256' };

async function hmac(secret, text) {
	const key = await crypto.subtle.importKey('raw', enc.encode(secret), HMAC, false, ['sign']);
	return crypto.subtle.sign('HMAC', key, enc.encode(text));
}

function safeEqual(a, b) {
	if (a.length !== b.length) return false;
	let r = 0;
	for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return r === 0;
}

// Compares hashes so the check takes the same time whatever the input length.
export async function passwordMatches(env, password) {
	if (!env.ADMIN_PASSWORD || typeof password !== 'string') return false;
	return safeEqual(await sha256(password), await sha256(env.ADMIN_PASSWORD));
}

// The session key comes from the admin password, so changing the password logs out every session.
// "Log out on all devices" changes the session epoch in the settings, which does the same without a new password.
//
// With several clients (lib/clients.js, env.CLIENT_ID is set) there is no ADMIN_PASSWORD: each client's key
// comes from SESSION_SECRET and its id, so it costs no database read and a cookie of one client is worth
// nothing at another. A new password writes a new session epoch instead. The label keeps this key apart from
// the password pepper below, which uses the same secret.
//
// The owner panel (env.OWNER_PASSWORD, never set for a client) has a key of its own, from SESSION_SECRET and
// its password: a new OWNER_PASSWORD logs the owner out, and no client id can make this label.
async function sessionKey(env) {
	const raw = env.CLIENT_ID
		? await hmac(env.SESSION_SECRET, `tinygallery/session/${env.CLIENT_ID}`)
		: env.OWNER_PASSWORD
			? await hmac(env.SESSION_SECRET, `tinygallery/owner-panel/${env.OWNER_PASSWORD}`)
			: await crypto.subtle.digest('SHA-256', enc.encode('tinygallery-session:' + env.ADMIN_PASSWORD));
	return crypto.subtle.importKey('raw', raw, HMAC, false, ['sign']);
}

// Whether there is anything to sign admin sessions with.
const canSign = env => Boolean(env.CLIENT_ID ? env.SESSION_SECRET : env.ADMIN_PASSWORD);

/* What the owner panel published for this client: settings 'owner', JSON { version, status, limit, billing,
   bills }, written only from the panel (lib/owner.js). status: 'active', 'paused' (visitors see a closed page,
   no uploads) or 'closed' (also no admin login); limit: the most bytes the gallery may store, or null.
   Heeded only on a site that has an owner panel (env.OWNED). */

const NOT_PUBLISHED = { status: 'active', limit: null, billing: null, bills: null };

export function published(env, raw) {
	if (!env.OWNED || !raw) return NOT_PUBLISHED;
	try {
		const o = JSON.parse(raw);
		return {
			status: o.status === 'paused' || o.status === 'closed' ? o.status : 'active',
			limit: o.limit > 0 ? o.limit : null,
			billing: Array.isArray(o.billing?.rates) ? { rates: o.billing.rates } : null,
			bills: Array.isArray(o.bills) ? o.bills : null,
		};
	} catch {
		return NOT_PUBLISHED;
	}
}

async function sign(env, value) {
	return b64url(await crypto.subtle.sign('HMAC', await sessionKey(env), enc.encode(value)));
}

const SESSION_DAYS = 30;

async function sessionEpoch(env) {
	const r = await env.DB.prepare("SELECT value FROM settings WHERE key = 'session_epoch'").first();
	return r?.value || '0';
}

// The session epoch and the gallery's status, in one read where there is an owner panel.
async function sessionState(env) {
	if (!env.OWNED) return { epoch: await sessionEpoch(env), status: 'active' };
	const { results } = await env.DB.prepare("SELECT key, value FROM settings WHERE key IN ('session_epoch', 'owner')").all();
	const value = k => results.find(r => r.key === k)?.value;
	return { epoch: value('session_epoch') || '0', status: published(env, value('owner')).status };
}

// The site owner's way into a client's admin, from the owner panel ("Open as client"): 2 hours, and signed over
// other words than an admin session, so neither can be made from the other. The "o" only says which one to check.
const ENTRY_HOURS = 2;

export async function entryCookie(env, epoch) {
	const exp = Math.floor(Date.now() / 1000) + ENTRY_HOURS * 3600;
	const value = `${exp}.o.${await sign(env, `owner:${exp}:${epoch}`)}`;
	return `session=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${ENTRY_HOURS * 3600}`;
}

// epoch: for a caller that has just read or written it, to save the database read.
export async function sessionCookie(env, epoch) {
	const exp = Math.floor(Date.now() / 1000) + SESSION_DAYS * 86400;
	const value = `${exp}.${await sign(env, `${exp}:${epoch ?? (await sessionEpoch(env))}`)}`;
	return `session=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_DAYS * 86400}`;
}

export const clearCookie = 'session=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0';

/* Folder passwords: PBKDF2 with few enough rounds to stay well inside the free plan's 10 ms CPU per request.
   Folder passwords guard client galleries, not accounts, so this is a fair trade. */

const FOLDER_ROUNDS = 10000;

const fromB64url = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));

async function pbkdf2(password, salt, rounds) {
	const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
	return crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: rounds }, key, 256);
}

export async function hashFolderPassword(password) {
	const salt = crypto.getRandomValues(new Uint8Array(16));
	return `pbkdf2$${FOLDER_ROUNDS}$${b64url(salt)}$${b64url(await pbkdf2(password, salt, FOLDER_ROUNDS))}`;
}

export async function folderPasswordMatches(stored, password) {
	if (typeof password !== 'string' || !stored) return false;
	const [, rounds, salt, hash] = stored.split('$');
	return safeEqual(b64url(await pbkdf2(password, fromB64url(salt), Number(rounds))), hash);
}

/* Admin passwords of several clients: each is in its client's own database (settings, 'admin_password'), hashed
   like a folder password, but over an HMAC of the password keyed with SESSION_SECRET (a pepper). A copy of the
   database alone is then not enough to try passwords against, and the client's id in it ties a hash to its client. */

const pepper = async (env, password) => b64url(await hmac(env.SESSION_SECRET, `tinygallery/password/${env.CLIENT_ID}/${password}`));

export async function hashAdminPassword(env, password) {
	return hashFolderPassword(await pepper(env, password));
}

export async function adminPasswordMatches(env, stored, password) {
	if (typeof password !== 'string' || !stored) return false;
	return folderPasswordMatches(stored, await pepper(env, password));
}

// The unlock cookie is signed with the folder's password hash, so a new password locks everyone out again.
const folderSignature = (env, f) => sign(env, `folder:${f.id}:${f.password_hash}`);

export async function folderCookie(env, f) {
	return `f${f.id}=${await folderSignature(env, f)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}`;
}

export async function folderUnlocked(request, env, f) {
	if (!f.password_hash) return true;
	const m = (request.headers.get('cookie') || '').match(new RegExp(`(?:^|;\\s*)f${f.id}=([A-Za-z0-9_-]+)`));
	return !!m && safeEqual(await folderSignature(env, f), m[1]);
}

// Shared by the admin login and folder passwords: at most 5 wrong tries per key (IP, or folder and IP) in 15 minutes.
export async function tooManyAttempts(env, key) {
	const since = Date.now() - 15 * 60 * 1000;
	await env.DB.prepare('DELETE FROM login_attempts WHERE at < ?').bind(since).run();
	const { n } = await env.DB.prepare('SELECT COUNT(*) AS n FROM login_attempts WHERE ip = ? AND at >= ?').bind(key, since).first();
	return n >= 5;
}

export async function recordFailedAttempt(env, key) {
	await env.DB.prepare('INSERT INTO login_attempts (ip, at) VALUES (?, ?)').bind(key, Date.now()).run();
}

// Who the session cookie belongs to: 'admin', 'owner' (the site owner, let in from the owner panel: see
// entryCookie) or null. A closed gallery has no admin sessions; the owner still gets in.
export async function sessionKind(request, env) {
	if (!canSign(env)) return null;
	// Visitors without a session cookie (nearly everyone) cost no database read.
	const m = (request.headers.get('cookie') || '').match(/(?:^|;\s*)session=(\d+)\.(o\.)?([A-Za-z0-9_-]+)/);
	if (!m || Number(m[1]) < Date.now() / 1000) return null;
	const owner = Boolean(m[2]);
	const { epoch, status } = await sessionState(env);
	if (!owner && status === 'closed') return null;
	if (!safeEqual(await sign(env, `${owner ? 'owner:' : ''}${m[1]}:${epoch}`), m[3])) return null;
	return owner ? 'owner' : 'admin';
}

export const isAdmin = async (request, env) => Boolean(await sessionKind(request, env));

/* The owner panel's own login (functions/api/owner): one password, OWNER_PASSWORD, and a cookie of its own
   name whose key is no client's (see sessionKey). Its epoch and its login attempts are in OWNER_DB. */

const OWNER_DAYS = 7;

export async function ownerPasswordMatches(env, password) {
	if (typeof password !== 'string') return false;
	return safeEqual(await sha256(password), await sha256(env.OWNER_PASSWORD));
}

async function ownerEpoch(env) {
	const r = await env.OWNER_DB.prepare("SELECT value FROM settings WHERE key = 'session_epoch'").first();
	return r?.value || '0';
}

export async function ownerCookie(env) {
	const exp = Math.floor(Date.now() / 1000) + OWNER_DAYS * 86400;
	const value = `${exp}.${await sign(env, `panel:${exp}:${await ownerEpoch(env)}`)}`;
	return `owner_session=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${OWNER_DAYS * 86400}`;
}

export const clearOwnerCookie = 'owner_session=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0';

export async function isOwner(request, env) {
	const m = (request.headers.get('cookie') || '').match(/(?:^|;\s*)owner_session=(\d+)\.([A-Za-z0-9_-]+)/);
	if (!m || Number(m[1]) < Date.now() / 1000) return false;
	return safeEqual(await sign(env, `panel:${m[1]}:${await ownerEpoch(env)}`), m[2]);
}
