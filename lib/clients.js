// Several clients on one deployment: each hostname is its own gallery, with its own database and bucket.
// CLIENTS (a variable in wrangler.toml) is a JSON object keyed by hostname:
//   {"maria.example.com": {"id": "maria", "db": "DB_MARIA", "photos": "PHOTOS_MARIA", "name": "Maria",
//     "img": "https://img-maria.example.com", "billing": {"vat": 25.5, "rates": [...]}}}
// db and photos name the D1 and R2 bindings; name (site name default), img (image domain), billing (same shape
// as BILLING), repo (source link in the footer) and icon (browser tab icon, a file under /icons/) are optional. Without CLIENTS the site is the single gallery it always was.
//
// Every function under functions/ exports its handlers through withClient. With CLIENTS set, a handler never
// sees the deployment's env: it gets a new one that holds this client's database and bucket under the usual
// names (DB, PHOTOS) and nothing of the other clients. Anything wrong with the setup answers 503 for every
// request, never another client's gallery.
//
// The owner panel (optional, README "Owner panel"): OWNER_HOST is one more hostname, which is no client's. Only
// functions/api/owner runs there, through withOwner, with the owner's own database (OWNER_DB) and the clients'
// databases, and no bucket at all. A client's function never gets OWNER_DB or OWNER_PASSWORD.

// SESSION_SECRET signs the sessions and peppers the admin passwords of every client (see lib/util.js).
const MIN_SECRET = 32;

const HOST = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/;
// The id goes into signing labels next to "/" separators, so it has none itself.
const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const BINDING = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
const FIELDS = ['id', 'db', 'photos', 'name', 'img', 'billing', 'repo', 'icon'];

// An empty CLIENTS is the same as none. "{}" is not empty: it is a list without clients, where every host
// answers 404, so a generated list that lost its last client never opens the single gallery by accident.
export const hasClients = env => (typeof env.CLIENTS === 'string' ? env.CLIENTS.trim() !== '' : env.CLIENTS != null);

// The clients by hostname, as a Map: a lookup in it cannot hit "constructor" or "__proto__" the way a lookup in
// an object can. Throws with the reason when anything in the list is wrong. Also used by scripts/invite.mjs.
export function readClients(raw) {
	let list;
	try {
		list = typeof raw === 'string' ? JSON.parse(raw) : raw;
	} catch {
		throw new Error('CLIENTS is not valid JSON');
	}
	if (!list || typeof list !== 'object' || Array.isArray(list)) throw new Error('CLIENTS must be an object keyed by hostname');
	const clients = new Map();
	// A database or bucket shared by two hosts would show one client's photos to the other, and a shared id
	// would make their session cookies work on both.
	const used = { id: new Map(), db: new Map(), photos: new Map() };
	for (const [host, c] of Object.entries(list)) {
		if (!HOST.test(host)) throw new Error(`"${host}" is not a lowercase hostname`);
		if (!c || typeof c !== 'object' || Array.isArray(c)) throw new Error(`${host}: not an object`);
		const unknown = Object.keys(c).find(k => !FIELDS.includes(k));
		if (unknown) throw new Error(`${host}: unknown field "${unknown}"`);
		if (typeof c.id !== 'string' || !ID.test(c.id)) throw new Error(`${host}: id must be 1 to 40 lowercase letters, digits or dashes`);
		for (const field of ['db', 'photos']) {
			if (typeof c[field] !== 'string' || !BINDING.test(c[field])) throw new Error(`${host}: ${field} must be a binding name`);
		}
		for (const field of ['id', 'db', 'photos']) {
			if (used[field].has(c[field])) throw new Error(`${host} and ${used[field].get(c[field])} share the ${field} "${c[field]}"`);
			used[field].set(c[field], host);
		}
		if (c.name !== undefined && (typeof c.name !== 'string' || !c.name.trim() || c.name.length > 60)) {
			throw new Error(`${host}: name must be 1 to 60 characters`);
		}
		if (c.img !== undefined && c.img !== '' && (typeof c.img !== 'string' || !/^https:\/\/[^\s/]+\/?$/.test(c.img))) {
			throw new Error(`${host}: img must be an https address without a path`);
		}
		if (c.billing !== undefined && (!c.billing || typeof c.billing !== 'object' || Array.isArray(c.billing))) {
			throw new Error(`${host}: billing must be an object`);
		}
		if (c.repo !== undefined && c.repo !== '' && (typeof c.repo !== 'string' || !/^https:\/\/[^\s"<>]+$/.test(c.repo))) {
			throw new Error(`${host}: repo must be an https address`);
		}
		if (c.icon !== undefined && (typeof c.icon !== 'string' || !/^\/icons\/[a-z0-9-]+\.(ico|png|svg)$/.test(c.icon))) {
			throw new Error(`${host}: icon must look like /icons/name.ico`);
		}
		clients.set(host, { id: c.id, db: c.db, photos: c.photos, name: c.name, img: c.img, billing: c.billing, repo: c.repo, icon: c.icon });
	}
	return clients;
}

const OWNER_BINDING = 'OWNER_DB';
const MIN_OWNER_PASSWORD = 12;

// The owner panel's hostname, or '' without one. It must not be a client's, and no client may be given the
// owner's database as its own: either mistake closes the whole site, clients included.
function ownerHostOf(env, clients) {
	const host = typeof env.OWNER_HOST === 'string' ? env.OWNER_HOST.trim() : '';
	if (!host) return '';
	if (!HOST.test(host)) throw new Error('OWNER_HOST is not a lowercase hostname');
	if (clients.has(host)) throw new Error(`OWNER_HOST ${host} is also a client's host`);
	for (const [h, c] of clients) {
		if (c.db === OWNER_BINDING || c.photos === OWNER_BINDING) throw new Error(`${h} uses the owner's binding ${OWNER_BINDING}`);
	}
	return host;
}

// The list is read once per isolate, not per request: it only changes with a deploy.
let last = { raw: null, owner: null, setup: null, error: null };

// { clients, ownerHost }, or throws with the reason.
function setupOf(env) {
	if (typeof env.CLIENTS !== 'string' || env.CLIENTS !== last.raw || env.OWNER_HOST !== last.owner) {
		let setup = null;
		let error = null;
		try {
			const clients = readClients(env.CLIENTS);
			setup = { clients, ownerHost: ownerHostOf(env, clients) };
		} catch (e) {
			error = e;
		}
		last = { raw: env.CLIENTS, owner: env.OWNER_HOST, setup, error };
	}
	if (last.error) throw last.error;
	return last.setup;
}

const notFound = () => new Response('Not found', { status: 404, headers: { 'cache-control': 'no-store' } });
const secretOk = env => typeof env.SESSION_SECRET === 'string' && env.SESSION_SECRET.length >= MIN_SECRET;
// Own properties only, and of the right kind: a name such as "constructor" or one that points at a variable
// is a missing binding.
const bindingOf = (env, name, method) => (Object.hasOwn(env, name) && typeof env[name]?.[method] === 'function' ? env[name] : null);

const unavailable = reason => {
	console.error(`CLIENTS: ${reason}`);
	return new Response('Service unavailable', { status: 503, headers: { 'cache-control': 'no-store' } });
};

// The panel's page (public/owner.html) with the headers public/_headers gives it at /owner.
async function ownerPage(env, url) {
	const page = await env.ASSETS.fetch(new URL('/owner', url));
	const response = new Response(page.body, page);
	response.headers.set('x-robots-tag', 'noindex');
	response.headers.set('referrer-policy', 'no-referrer');
	return response;
}

// The env of the client the request is for: { env }, or { response } when there is none to give.
// An unknown host gets the same plain 404 on every route, whatever the other hosts are.
export function clientEnv(env, request) {
	let setup;
	try {
		setup = setupOf(env);
	} catch (e) {
		return { response: unavailable(e.message) };
	}
	if (!secretOk(env)) return { response: unavailable(`SESSION_SECRET must be set, at least ${MIN_SECRET} characters`) };
	// The URL's hostname is already lowercase and has no port.
	const url = new URL(request.url);
	const host = url.hostname;
	const c = setup.clients.get(host);
	if (!c) {
		// The owner's host has no gallery: its front page is the panel, every other gallery address is 404.
		if (host === setup.ownerHost && url.pathname === '/') {
			return { response: ownerPage(env, url) };
		}
		return { response: notFound() };
	}

	const DB = bindingOf(env, c.db, 'prepare');
	const PHOTOS = bindingOf(env, c.photos, 'head');
	if (!DB) return { response: unavailable(`${host}: no D1 binding "${c.db}"`) };
	if (!PHOTOS) return { response: unavailable(`${host}: no R2 binding "${c.photos}"`) };

	return {
		env: {
			DB,
			PHOTOS,
			ASSETS: env.ASSETS,
			CLIENT_ID: c.id,
			SESSION_SECRET: env.SESSION_SECRET,
			PHOTOGRAPHER: c.name || env.PHOTOGRAPHER,
			// Never the deployment's own IMG_URL: that belongs to another bucket.
			IMG_URL: c.img || '',
			// With an owner panel the deployment's BILLING is the default: it gives the time zone and the VAT, and
			// the panel sets the prices. Without one a client is billed only by its own setting.
			BILLING: c.billing ?? (setup.ownerHost ? env.BILLING : undefined),
			REPO_URL: c.repo ?? env.REPO_URL,
			ICON: c.icon,
			// Whether to heed what an owner panel wrote into this client's database (status, limit, prices).
			OWNED: Boolean(setup.ownerHost),
		},
	};
}

// The owner panel's env: { env }, or { response }. Every host but OWNER_HOST gets the plain 404, as do all
// hosts when there is no owner panel.
export function ownerEnv(env, request) {
	if (!hasClients(env) || typeof env.OWNER_HOST !== 'string' || !env.OWNER_HOST.trim()) return { response: notFound() };
	let setup;
	try {
		setup = setupOf(env);
	} catch (e) {
		return { response: unavailable(e.message) };
	}
	if (new URL(request.url).hostname !== setup.ownerHost) return { response: notFound() };
	if (!secretOk(env)) return { response: unavailable(`SESSION_SECRET must be set, at least ${MIN_SECRET} characters`) };
	if (typeof env.OWNER_PASSWORD !== 'string' || env.OWNER_PASSWORD.length < MIN_OWNER_PASSWORD) {
		return { response: unavailable(`OWNER_PASSWORD must be set, at least ${MIN_OWNER_PASSWORD} characters`) };
	}
	const OWNER_DB = bindingOf(env, OWNER_BINDING, 'prepare');
	if (!OWNER_DB) return { response: unavailable(`no D1 binding "${OWNER_BINDING}"`) };
	return {
		env: {
			OWNER_DB,
			SESSION_SECRET: env.SESSION_SECRET,
			OWNER_PASSWORD: env.OWNER_PASSWORD,
			// The default billing setting of clients that have none of their own.
			BILLING: env.BILLING,
			// Databases only, no buckets: the panel never touches a photo. DB is null when the binding is missing,
			// which the panel shows as an error for that one client.
			CLIENTS: [...setup.clients].map(([host, c]) => ({ id: c.id, host, name: c.name || '', billing: c.billing, DB: bindingOf(env, c.db, 'prepare') })),
		},
	};
}

const wrapped = new WeakMap();
// For the test that checks no function was left unwrapped: 'client', 'owner' or undefined.
export const wrapKind = fn => wrapped.get(fn);
export const isWrapped = fn => wrapped.has(fn);

// Wraps a Pages Function handler. Without CLIENTS it calls the handler as it is. With CLIENTS the handler gets
// only the request, its params, waitUntil and the client's env: not next() or the deployment's env.
export function withClient(handler) {
	const fn = context => {
		if (!hasClients(context.env)) return handler(context);
		const client = clientEnv(context.env, context.request);
		if (client.response) return client.response;
		return handler({ request: context.request, params: context.params, waitUntil: context.waitUntil, env: client.env });
	};
	wrapped.set(fn, 'client');
	return fn;
}

// The same for the owner panel's API (functions/api/owner): only OWNER_HOST reaches the handler.
export function withOwner(handler) {
	const fn = context => {
		const owner = ownerEnv(context.env, context.request);
		if (owner.response) return owner.response;
		return handler({ request: context.request, params: context.params, waitUntil: context.waitUntil, env: owner.env });
	};
	wrapped.set(fn, 'owner');
	return fn;
}
