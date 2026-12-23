#!/usr/bin/env node
// Several clients on one site, checked over HTTP: `npm run test:multi`. Needs no server running and no setup.
// It builds a copy of the site in .wrangler/test-multi (git-ignored) with two clients, each with its own local
// database and bucket, starts `wrangler pages dev` there on 127.0.0.1:8789, and calls it under two hostnames
// (and some that are no client's) to show that nothing of one client is reachable at the other: albums,
// folders, photo files, sessions, unlocked folders, invites and passwords. A third hostname is the owner panel
// (OWNER_HOST) with its own database: its API, pausing and closing, the storage limit, bills and "open as client".
// With --serve the server stays up after the checks, for a look in a browser, until Ctrl+C.
// Everything is local and made new on each run, the secrets too. At the end it stops the server it started (its
// own process tree, nothing else) and checks the port is free again, also after a failure.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, pbkdf2Sync, randomBytes } from 'node:crypto';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PORT = 8789;
const IP = '127.0.0.1';
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const site = join(root, '.wrangler', 'test-multi');
const WRANGLER = 'npx --yes wrangler@4';

// The hostnames are only ever sent as the Host header to 127.0.0.1, so they need not resolve.
const A = 'anna.localhost';
const B = 'ben.localhost';
const P = 'panel.localhost';
const SERVE = process.argv.includes('--serve');
const ZONE = 'Europe/Helsinki';
const STRANGERS = ['carl.localhost', IP, 'localhost', 'tinygallery-test-multi.pages.dev'];
const CLIENTS = {
	[A]: { id: 'anna', db: 'DB_ANNA', photos: 'PHOTOS_ANNA', name: 'Anna', repo: 'https://example.com/anna', icon: '/icons/anna.ico' },
	[B]: { id: 'ben', db: 'DB_BEN', photos: 'PHOTOS_BEN', name: 'Ben' },
};
const DATABASES = { [A]: 'test-multi-anna', [B]: 'test-multi-ben', [P]: 'test-multi-owner' };

let passed = 0;
const failures = [];
function check(name, ok, detail = '') {
	if (ok) passed++;
	else failures.push(`${name}${detail ? ` (${detail})` : ''}`);
	console.log(`${ok ? '  ok ' : 'FAIL '} ${name}${!ok && detail ? ` (${detail})` : ''}`);
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Whether the port is free: this process can listen on it for a moment.
const portFree = () => new Promise(done => {
	const probe = net.createServer();
	probe.once('error', () => done(false));
	probe.listen(PORT, IP, () => probe.close(() => done(true)));
});

// One request to the local server under a hostname. Answers { status, text, data, cookie, headers }: cookie is
// what the answer set, ready to send back.
function req(host, path, { method = 'GET', body, raw, cookie = '', headers = {} } = {}) {
	const h = { host: host === IP ? `${IP}:${PORT}` : host, ...headers };
	if (cookie) h.cookie = cookie;
	const payload = raw ?? (body === undefined ? undefined : JSON.stringify(body));
	if (body !== undefined && !raw) h['content-type'] = 'application/json';
	if (payload !== undefined) h['content-length'] = Buffer.byteLength(payload);
	if (/^.api.(admin|owner)./.test(path) && method !== 'GET' && !('x-admin' in h)) h['x-admin'] = '1';
	return new Promise((done, failed) => {
		const request = http.request({ host: IP, port: PORT, path, method, headers: h }, res => {
			const parts = [];
			res.on('data', d => parts.push(d));
			res.on('end', () => {
				const text = Buffer.concat(parts).toString('latin1');
				let data = null;
				try { data = JSON.parse(text); } catch {}
				const cookies = (res.headers['set-cookie'] || []).map(c => c.split(';')[0]).filter(c => !c.endsWith('='));
				done({ status: res.statusCode, text, data, cookie: cookies.join('; '), headers: res.headers });
			});
		});
		request.setTimeout(30000, () => request.destroy(new Error(`${method} ${path} timed out`)));
		request.on('error', failed);
		request.end(payload);
	});
}
const admin = (host, path, opts) => req(host, `/api/admin/${path}`, opts);
const owner = (path, opts, host = P) => req(host, `/api/owner/${path}`, opts);

// Runs wrangler in the test site's folder and waits for it. Answers its output; throws when it fails.
function wrangler(args) {
	const r = spawnSync(`${WRANGLER} ${args}`, { cwd: site, shell: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
	if (r.status !== 0) throw new Error(`wrangler ${args} failed:\n${r.stdout || ''}${r.stderr || ''}`);
	return r.stdout || '';
}
// SQL into one client's local database, through a file (quotes do not survive every shell).
function sql(host, name, text) {
	writeFileSync(join(site, name), text);
	wrangler(`d1 execute ${DATABASES[host]} --local --file ${name} -y`);
}

let server = null;
let serverLog = '';
// Stops the server this run started: its whole process tree (the shell, npx, wrangler and workerd), found from
// the one process id this script got from spawn, never by name or port.
async function stopServer() {
	if (!server) return;
	const { pid } = server;
	const gone = server.exitCode !== null;
	server = null;
	if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
	else if (!gone) { try { process.kill(-pid, 'SIGTERM'); } catch {} }
	for (let i = 0; i < 40 && !(await portFree()); i++) await sleep(250);
}

function buildSite() {
	rmSync(site, { recursive: true, force: true });
	mkdirSync(site, { recursive: true });
	for (const part of ['functions', 'lib', 'public']) cpSync(join(root, part), join(site, part), { recursive: true });
	// Wrangler takes the nearest folder with a package.json as the Pages project. Without one here that is the
	// real project above, and the server would run with its wrangler.toml, .dev.vars and local database.
	writeFileSync(join(site, 'package.json'), '{ "private": true, "type": "module" }\n');
	const date = readFileSync(join(root, 'wrangler.toml'), 'utf8').match(/^compatibility_date = "(.*)"$/m)[1];
	const ids = { [A]: 'a', [B]: 'b' };
	writeFileSync(join(site, 'wrangler.toml'), `# Made by scripts/test-multi.mjs on each run. Local only: none of these names exist at Cloudflare.
name = "tinygallery-test-multi"
pages_build_output_dir = "./public"
compatibility_date = "${date}"

[vars]
PHOTOGRAPHER = "Default name"
REPO_URL = ""
IMG_URL = "https://img.example.com"
CLIENTS = '${JSON.stringify(CLIENTS)}'
OWNER_HOST = "${P}"
BILLING = '${JSON.stringify({ vat: 24, timezone: ZONE, rates: [{ from: '2020-01', per_gb: 0.5 }] })}'

# The deployment's own database and bucket, which no client may reach.
[[d1_databases]]
binding = "DB"
database_name = "test-multi-own"
database_id = "00000000-0000-4000-8000-000000000000"

[[r2_buckets]]
binding = "PHOTOS"
bucket_name = "test-multi-own"

# The owner panel's database.
[[d1_databases]]
binding = "OWNER_DB"
database_name = "${DATABASES[P]}"
database_id = "00000000-0000-4000-8000-00000000000c"
${[A, B].map(host => `
[[d1_databases]]
binding = "${CLIENTS[host].db}"
database_name = "${DATABASES[host]}"
database_id = "00000000-0000-4000-8000-00000000000${ids[host]}"

[[r2_buckets]]
binding = "${CLIENTS[host].photos}"
bucket_name = "${DATABASES[host]}"
`).join('')}`);
	// Random on each run. ADMIN_PASSWORD is there to show it opens nothing while CLIENTS is set.
	const ownPassword = randomBytes(18).toString('hex');
	const ownerPassword = randomBytes(18).toString('hex');
	writeFileSync(join(site, '.dev.vars'), `SESSION_SECRET=${randomBytes(32).toString('hex')}\nADMIN_PASSWORD=${ownPassword}\nOWNER_PASSWORD=${ownerPassword}\n`);
	return { ownPassword, ownerPassword };
}

// The same private folder in both databases: same id, link and password hash. Its unlock cookie from one client
// must still not open it at the other, and with rows this alike only the signing key can be the reason.
const FOLDER = { token: 'SameFolder12', password: `folder ${randomBytes(6).toString('hex')}` };
function folderSql() {
	const salt = randomBytes(16);
	const hash = `pbkdf2$10000$${salt.toString('base64url')}$${pbkdf2Sync(FOLDER.password, salt, 10000, 32, 'sha256').toString('base64url')}`;
	return `INSERT INTO folders (id, token, title, password_hash) VALUES (1, '${FOLDER.token}', 'Same folder', '${hash}');\n`;
}

const newKey = () => Array.from(randomBytes(20), b => 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'[b % 62]).join('');
// The three files of a "photo" under a key, filled with one letter so each client's files can be told apart.
async function uploadFiles(host, cookie, key, letter) {
	for (const size of ['t', 'd', 'o']) {
		await admin(host, `upload/${key}/${size}`, {
			method: 'PUT', cookie, raw: Buffer.alloc(64, letter),
			headers: { 'content-type': 'image/jpeg', ...(size === 'o' ? { 'x-name': 'photo.jpg' } : {}) },
		});
	}
}
// An invite link from scripts/invite.mjs, as the site owner would make it. Answers the token in it.
function invite(host) {
	const r = spawnSync(process.execPath, [join(root, 'scripts', 'invite.mjs'), host, '--local', '--config', site], { encoding: 'utf8' });
	const m = (r.stdout || '').match(new RegExp(`https://${host}/admin#invite=([A-Za-z0-9]{32})\\s`));
	if (r.status !== 0 || !m) throw new Error(`invite.mjs failed for ${host}:\n${r.stdout || ''}${r.stderr || ''}`);
	return m[1];
}

// The owner panel, after the two clients have their albums: anna has one album with one photo (key), ben none.
async function ownerChecks({ ownerPassword, cookieA, cookieB, passwordA, album, key }) {
	const thisMonth = new Date().toLocaleDateString('en-CA', { timeZone: ZONE }).slice(0, 7);
	const lastMonth = new Date(Date.UTC(Number(thisMonth.slice(0, 4)), Number(thisMonth.slice(5)) - 2, 15)).toISOString().slice(0, 7);

	console.log('\nOwner panel: where it answers');
	const root0 = await req(P, '/');
	const page = await req(P, '/owner');
	const script = await req(P, '/owner.js');
	check('/ on the owner host is the panel, also at /owner, and search engines are told to skip it', root0.status === 200 && root0.text === page.text
		&& /noindex/.test(root0.headers['x-robots-tag'] || '') && root0.headers['referrer-policy'] === 'no-referrer'
		&& root0.headers['content-security-policy'] === page.headers['content-security-policy'] && /default-src 'self'/.test(root0.headers['content-security-policy'] || '')
		&& page.status === 200 && page.text.includes('/owner.js') && /noindex/.test(page.headers['x-robots-tag'] || '')
		&& script.status === 200 && /no-cache/.test(script.headers['cache-control'] || ''), `${root0.status} ${JSON.stringify(root0.headers)} ${page.status} ${page.headers['x-robots-tag']} ${script.headers['cache-control']}`);
	const gallery = [];
	for (const path of ['/a/x', `/f/${FOLDER.token}`, `/img/${key}/t`, '/api/home', `/api/album/${album.slug}`, '/api/admin/state']) gallery.push((await req(P, path)).status);
	gallery.push((await admin(P, 'login', { method: 'POST', body: { password: ownerPassword } })).status);
	check('the owner host has no gallery and no gallery admin', gallery.every(s => s === 404), gallery.join());
	const elsewhere = [];
	for (const host of [A, B, ...STRANGERS]) {
		elsewhere.push((await owner('state', {}, host)).status, (await owner('login', { method: 'POST', body: { password: ownerPassword } }, host)).status);
	}
	check('the owner API is 404 on every other host, the right password included', elsewhere.every(s => s === 404), elsewhere.join());

	console.log('\nOwner panel: login and list');
	check('it asks for a login', (await owner('state')).status === 401);
	check('a wrong password and a client\'s password are refused', (await owner('login', { method: 'POST', body: { password: `no ${randomBytes(9).toString('hex')}` } })).status === 401
		&& (await owner('login', { method: 'POST', body: { password: passwordA } })).status === 401);
	const login = await owner('login', { method: 'POST', body: { password: ownerPassword } });
	const cookieP = login.cookie;
	check('the owner password logs in', login.status === 200 && /^owner_session=/.test(cookieP), login.text);
	const crossed = [(await admin(A, 'state', { cookie: cookieP })).status, (await admin(A, 'state', { cookie: cookieP.replace('owner_session=', 'session=') })).status,
		(await owner('state', { cookie: cookieA })).status, (await owner('state', { cookie: cookieA.replace('session=', 'owner_session=') })).status];
	check('the owner session is nothing at a client, a client session nothing at the panel', crossed.join() === '401,401,401,401', crossed.join());
	check('a write without the x-admin header is refused', (await owner('clients/anna', { method: 'PATCH', cookie: cookieP, body: { note: 'x' }, headers: { 'x-admin': '0' } })).status === 400);

	let state = null;
	const load = async () => { const r = await owner('state', { cookie: cookieP }); state = r.data; return r; };
	const client = id => state.clients.find(c => c.id === id);
	const first = await load();
	check('the list has both clients with their own figures', first.status === 200 && state.clients.length === 2 && client('anna').photos === 1 && client('ben').photos === 0
		&& client('anna').has_password && client('ben').has_password && client('anna').last_login > Date.now() - 600000
		&& client('anna').status === 'active' && client('anna').price?.per_gb === 0.5 && client('anna').host === A, first.text.slice(0, 400));
	check('the answer holds no secret', !first.text.includes(ownerPassword) && !first.text.includes(passwordA) && !/pbkdf2|"hash"|session_epoch/.test(first.text));
	const stateA = await admin(A, 'state', { cookie: cookieA });
	check('the client was told: active, no limit, billing on', stateA.data?.status === 'active' && stateA.data.limit === null && stateA.data.billing === true && stateA.data.asOwner === false, stateA.text.slice(0, 200));
	check('a client\'s answers do not hold the owner\'s data', !/owner_entry|"version"|"bills"/.test(stateA.text) && !/owner_entry|"version"/.test((await req(A, '/api/home')).text));

	console.log('\nOwner panel: prices and bills');
	const change = (id, path, opts) => owner(`clients/${id}${path}`, { cookie: cookieP, ...opts });
	const price = await change('anna', '/rates', { method: 'PUT', body: { from: thisMonth, per_gb: 0.2, vat: 10 } });
	const past = await change('anna', '/rates', { method: 'PUT', body: { from: lastMonth, per_gb: 9 } });
	check('a price from this month is taken and published, one for last month refused', price.status === 200 && price.data.published === true && past.status === 400, `${price.text} ${past.text}`);
	// Last month Anna stored 2.5 GB at most.
	sql(A, 'days.sql', `INSERT INTO storage_days (day, bytes, closing) VALUES ('${lastMonth}-10', 2500000000, 2500000000);\n`);
	await load();
	const bill = client('anna').bills[0];
	check('last month gets its bill at the old price: 3 GB at 0.50 plus 24%', client('anna').bills.length === 1 && bill.month === lastMonth && bill.gb === 3
		&& bill.net === 150 && bill.tax === 36 && bill.total === 186 && bill.paid === false && client('anna').unpaid === 186 && !client('anna').unpublished, JSON.stringify(client('anna').bills));
	const billing = async () => Object.fromEntries((await admin(A, 'billing', { cookie: cookieA })).data.months.map(m => [m.month, m]));
	let months = await billing();
	check('the client\'s Billing page shows it as unpaid, and this month at the new price', months[lastMonth]?.total === 186 && months[lastMonth].paid === false
		&& months[thisMonth].per_gb === 0.2 && months[thisMonth].vat === 10, JSON.stringify(months[lastMonth]));
	const paid = await change('anna', `/bills/${lastMonth}`, { method: 'PUT', body: { paid: true } });
	months = await billing();
	await load();
	check('marked paid: in the panel, on the client\'s page and in the year\'s totals', paid.data?.published === true && months[lastMonth].paid === true
		&& client('anna').unpaid === 0 && state.years[0]?.paid === 186 && state.years[0].unpaid === 0, paid.text);

	console.log('\nOwner panel: paused and closed');
	const visitor = async () => {
		const got = [];
		for (const path of ['/api/home', `/api/album/${album.slug}`, `/api/f/${FOLDER.token}`, '/api/album/none', `/img/${key}/o`, `/img/${key}/o?dl`, `/img/${key}/t`]) got.push((await req(A, path)).status);
		got.push((await req(A, `/api/f/${FOLDER.token}/unlock`, { method: 'POST', body: { password: FOLDER.password } })).status);
		return got.join();
	};
	const open = await visitor();
	const pause = await change('anna', '', { method: 'PATCH', body: { status: 'paused' } });
	const shut = await visitor();
	const home = await req(A, '/api/home');
	check('paused: the public addresses answer 503, originals 403; a known thumbnail still loads', open === '200,200,401,404,200,200,200,200'
		&& pause.data?.published === true && shut === '503,503,503,503,403,403,200,503' && home.data?.paused === true && home.data.photographer === 'Anna'
		&& Object.keys(home.data).length === 2, `${open} / ${shut}`);
	const preview = await req(A, `/a/${album.slug}`);
	check('paused: the link preview has the site name only', preview.status === 200 && !preview.text.includes('Only at Anna') && preview.text.includes('content="Anna"') && !preview.text.includes(key));
	check('the other client is open', (await req(B, '/api/home')).status === 200);
	const k = newKey();
	const up = await admin(A, `upload/${k}/t`, { method: 'PUT', cookie: cookieA, raw: Buffer.alloc(64, 'a'), headers: { 'content-type': 'image/jpeg' } });
	const pausedState = await admin(A, 'state', { cookie: cookieA });
	check('paused: the client is logged in, sees it, and cannot upload', pausedState.data?.status === 'paused' && up.status === 403 && up.data?.paused === true
		&& (await admin(A, 'login', { method: 'POST', body: { password: passwordA } })).status === 200, `${pausedState.status} ${up.status}`);

	await change('anna', '', { method: 'PATCH', body: { status: 'closed' } });
	const closed = [(await admin(A, 'state', { cookie: cookieA })).status, (await admin(A, 'login', { method: 'POST', body: { password: passwordA } })).status, (await req(A, '/api/home')).status];
	check('closed: the session stops, the password is refused, visitors as paused', closed.join() === '401,403,503', closed.join());

	console.log('\nOwner panel: open as client');
	const entry = await change('anna', '/entry', { method: 'POST' });
	const token = entry.data?.url?.split('#owner=')[1] || '';
	const enter = (host, t, headers = {}) => admin(host, 'owner-entry', { method: 'POST', body: { token: t }, headers });
	const refused = [(await enter(B, token)).status, (await enter(A, token, { 'x-admin': '0' })).status, (await enter(A, newKey() + newKey().slice(0, 12))).status];
	const inside = await enter(A, token);
	const as = await admin(A, 'state', { cookie: inside.cookie });
	check('the one-time address opens the closed client\'s admin as the owner, and only there', entry.data?.url?.startsWith(`https://${A}/admin#owner=`) && refused.join() === '403,400,403'
		&& inside.status === 200 && /^session=[0-9]+[.]o[.]/.test(inside.cookie) && as.status === 200 && as.data.asOwner === true && as.data.status === 'closed', `${refused} ${inside.status} ${as.status}`);
	check('once', (await enter(A, token)).status === 403);
	const forged = inside.cookie.replace('.o.', '.');
	const limits = [(await admin(A, 'state', { cookie: forged })).status, (await admin(B, 'state', { cookie: inside.cookie })).status,
		(await admin(A, 'password', { method: 'PUT', cookie: inside.cookie, body: { current: passwordA, password: `new ${randomBytes(9).toString('hex')}` } })).status];
	check('the owner\'s session cannot be turned into a client\'s, is nothing at the other client, and cannot change the password', limits.join() === '401,401,403', limits.join());
	const two = (await change('anna', '/entry', { method: 'POST' })).data.url.split('#owner=')[1];
	const raced = await Promise.all([enter(A, two), enter(A, two)]);
	check('two uses at once: exactly one gets in', raced.map(r => r.status).sort().join() === '200,403', raced.map(r => r.status).join());

	await change('anna', '', { method: 'PATCH', body: { status: 'active' } });
	check('active again: visitors and the client\'s old session are back', (await visitor()) === open && (await admin(A, 'state', { cookie: cookieA })).status === 200);

	console.log('\nOwner panel: storage limit');
	// A photo here is three files of 64 bytes. Ben has one in the trash, which counts: 192 bytes once counted.
	await admin(B, 'storage', { method: 'POST', cookie: cookieB, body: {} });
	const albumB = (await admin(B, 'albums', { method: 'POST', cookie: cookieB, body: { title: 'Limited' } })).data;
	const photo = async () => { const k2 = newKey(); await uploadFiles(B, cookieB, k2, 'b'); return { key: k2, w: 1200, h: 800 }; };
	const save = list => admin(B, `albums/${albumB.id}/photos`, { method: 'POST', cookie: cookieB, body: { photos: list } });
	const limited = await change('ben', '', { method: 'PATCH', body: { limit_gb: 0.0000006 } }); // 600 bytes: two more photos
	const three = [await photo(), await photo(), await photo()];
	const part = await save(three);
	const got = (part.data?.photos || []).map(p => (p.id ? 'saved' : p.limit ? 'limit' : 'other')).join();
	check('a save takes what fits under the limit and refuses the rest', limited.data?.published === true && got === 'saved,saved,limit' && /trash/.test(part.data.photos[2].error), part.text.slice(0, 300));
	const gone = [(await req(B, `/img/${three[2].key}/t`)).status, (await req(B, `/img/${three[0].key}/t`)).status];
	check('the refused photo\'s files are removed', gone.join() === '404,200', gone.join());
	const more = await admin(B, `upload/${newKey()}/t`, { method: 'PUT', cookie: cookieB, raw: Buffer.alloc(64, 'b'), headers: { 'content-type': 'image/jpeg' } });
	await change('ben', '', { method: 'PATCH', body: { limit_gb: 0.000000576 } }); // exactly what is stored
	const full = await admin(B, `upload/${newKey()}/t`, { method: 'PUT', cookie: cookieB, raw: Buffer.alloc(64, 'b'), headers: { 'content-type': 'image/jpeg' } });
	check('a file is taken while there is room and refused at the limit', more.status === 200 && full.status === 507 && full.data?.limit === true, `${more.status} ${full.status}`);
	check('the gallery stays online at the limit', (await req(B, '/api/home')).status === 200 && (await admin(B, 'state', { cookie: cookieB })).data.limit === 576);
	await change('ben', '', { method: 'PATCH', body: { limit_gb: null } });
	check('without a limit uploads go on', (await save([await photo()])).data?.photos?.[0]?.id > 0);

	console.log('\nOwner panel: invites, log, log out');
	const made = await change('ben', '/invite', { method: 'POST' });
	const inviteToken = made.data?.link?.split('#invite=')[1] || '';
	const reset = `ben ${randomBytes(9).toString('hex')}`;
	const used = await admin(B, 'invite', { method: 'POST', body: { token: inviteToken, password: reset } });
	check('an invite link from the panel sets a new password at its client', made.data?.link?.startsWith(`https://${B}/admin#invite=`) && used.status === 200
		&& (await admin(B, 'login', { method: 'POST', body: { password: reset } })).status === 200, `${made.status} ${used.status}`);
	const last = await load();
	const actions = state.log.map(l => l.action);
	check('the log has the logins, changes, entries and invites, and no token', ['login', 'new client', 'price', 'paid', 'settings', 'open as client', 'invite'].every(a => actions.includes(a))
		&& ![token, two, inviteToken].some(t => t && last.text.includes(t)), actions.join());
	const out = await owner('logout-all', { method: 'POST', cookie: cookieP });
	check('log out on all devices ends the owner session', out.status === 200 && (await owner('state', { cookie: cookieP })).status === 401
		&& (await admin(A, 'state', { cookie: cookieA })).status === 200);
}

async function run() {
	if (!(await portFree())) {
		throw new Error(`Port ${PORT} on ${IP} is in use by something this test did not start. Stop it first; this test touches nothing it did not start.`);
	}
	console.log(`Building the test site in ${site}`);
	const { ownPassword, ownerPassword } = buildSite();
	const schema = readFileSync(join(root, 'schema.sql'), 'utf8');
	const folder = folderSql();
	for (const host of [A, B]) sql(host, 'seed.sql', `${schema}\n${folder}`);
	wrangler('d1 execute test-multi-own --local --file seed.sql -y');
	sql(P, 'owner.sql', readFileSync(join(root, 'owner-schema.sql'), 'utf8'));

	console.log(`Starting wrangler pages dev on ${IP}:${PORT}`);
	server = spawn(`${WRANGLER} pages dev public --port ${PORT} --ip ${IP}`, {
		cwd: site, shell: true, stdio: ['ignore', 'pipe', 'pipe'],
		// Its own process group, so the whole tree can be stopped (Windows goes by the process id instead).
		detached: process.platform !== 'win32',
	});
	server.stdout.on('data', d => { serverLog += d; });
	server.stderr.on('data', d => { serverLog += d; });
	for (let i = 0; ; i++) {
		if (server.exitCode !== null) throw new Error('wrangler pages dev stopped by itself');
		if (i > 240) throw new Error('wrangler pages dev did not answer within 2 minutes');
		if (await req(A, '/api/home').then(() => true, () => false)) break;
		await sleep(500);
	}
	// Before anything is written: the server must be the test site, not a gallery with real data. The home
	// page data only reads.
	const probe = [await req(A, '/api/home'), await req('carl.localhost', '/api/home')];
	if (probe[0].data?.photographer !== 'Anna' || probe[1].status !== 404) {
		throw new Error(`The server did not start with the test site's settings (${probe.map(r => r.status)}). Nothing was written.`);
	}

	console.log('\nHosts that are no client\'s');
	const key0 = newKey();
	const paths = ['/', '/a/x', '/f/x', `/f/${FOLDER.token}`, '/img/x/t', `/img/${key0}/t`, '/api/home', `/api/f/${FOLDER.token}`];
	for (const host of STRANGERS) {
		const got = [];
		for (const path of paths) got.push((await req(host, path)).status);
		got.push((await admin(host, 'login', { method: 'POST', body: { password: ownPassword } })).status);
		got.push((await admin(host, 'invite', { method: 'POST', body: { token: 'x'.repeat(32), password: 'x'.repeat(12) } })).status);
		got.push((await admin(host, 'state')).status);
		check(`${host}: 404 on /, /a/x, /f/x, /img/x/t, /api/home and /api/admin/login`, got.every(s => s === 404), got.join());
	}
	check('HEAD /img at a stranger: 404', (await req('carl.localhost', `/img/${key0}/t`, { method: 'HEAD' })).status === 404);

	console.log('\nTwo clients');
	const homeA = await req(A, '/api/home');
	const homeB = await req(B, '/api/home');
	check('each host has its own site name', homeA.data?.photographer === 'Anna' && homeB.data?.photographer === 'Ben', `${homeA.text} ${homeB.text}`);
	check('the deployment\'s image domain is not a client\'s', homeA.data?.img === '' && homeB.data?.img === '');
	const pageA = await req(A, '/');
	const pageB = await req(B, '/');
	const lost = await req(A, '/a/no-such-album');
	check('a client\'s own tab icon and source link, and none of them at the other', pageA.text.includes('<link rel="icon" href="/icons/anna.ico">')
		&& lost.text.includes('/icons/anna.ico') && !pageB.text.includes('rel="icon"') && homeA.data.repo === 'https://example.com/anna' && homeB.data.repo === '');
	check('the home page comes with the client\'s name in its link preview', pageA.status === 200 && pageA.text.includes('content="Anna"'));
	const early = await admin(A, 'login', { method: 'POST', body: { password: ownPassword } });
	check('ADMIN_PASSWORD logs in nowhere; login points at the invite link', early.status === 403 && /invite link/.test(early.data?.error) && !early.cookie, early.text);

	console.log('\nInvites (scripts/invite.mjs --local)');
	const passwords = { a: `anna ${randomBytes(9).toString('hex')}`, b: `ben ${randomBytes(9).toString('hex')}` };
	const tokenA = invite(A);
	const use = (host, token, password) => admin(host, 'invite', { method: 'POST', body: { token, password } });
	check('an invite of one client is refused by the other', (await use(B, tokenA, passwords.b)).status === 403);
	check('an invite without the x-admin header is refused', (await admin(A, 'invite', { method: 'POST', body: { token: tokenA, password: passwords.a }, headers: { 'x-admin': '0' } })).status === 400);
	const invited = await use(A, tokenA, passwords.a);
	let cookieA = invited.cookie;
	check('the invite sets the password and logs in', invited.status === 200 && /^session=/.test(cookieA), invited.text);
	const stateA = await admin(A, 'state', { cookie: cookieA });
	check('state opens, offers the password form and holds no hash or invite', stateA.status === 200 && stateA.data.ownPassword === true
		&& !/admin_password|invite|pbkdf2/.test(stateA.text));
	const reused = await use(A, tokenA, `other ${randomBytes(9).toString('hex')}`);
	check('a used invite is refused', reused.status === 403, reused.text);
	check('the password logs in', (await admin(A, 'login', { method: 'POST', body: { password: passwords.a } })).status === 200);

	// Expired a second ago, written the way the script writes one.
	const lateToken = randomBytes(16).toString('hex');
	const lateInvite = JSON.stringify({ hash: createHash('sha256').update(lateToken).digest('hex'), expires: Date.now() - 1000 });
	sql(B, 'invite.sql', `INSERT INTO settings (key, value) VALUES ('invite', '${lateInvite}') ON CONFLICT(key) DO UPDATE SET value = excluded.value;\n`);
	const expired = await use(B, lateToken, passwords.b);
	check('an expired invite is refused, with the same answer', expired.status === 403 && expired.text === reused.text, expired.text);

	// Two requests with one link at the same moment, each with its own password.
	const tokenB = invite(B);
	const pair = [passwords.b, `ben ${randomBytes(9).toString('hex')}`];
	const raced = await Promise.all(pair.map(p => use(B, tokenB, p)));
	const winner = raced.findIndex(r => r.status === 200);
	const logins = [];
	for (const p of pair) logins.push((await admin(B, 'login', { method: 'POST', body: { password: p } })).status);
	check('two uses of one invite at once: exactly one wins', raced.map(r => r.status).sort().join() === '200,403'
		&& logins[winner] === 200 && logins[1 - winner] === 401, `${raced.map(r => r.status)} then ${logins}`);
	passwords.b = pair[winner];
	const cookieB = raced[winner]?.cookie || '';

	console.log('\nSessions');
	const sessions = [(await admin(A, 'state', { cookie: cookieA })).status, (await admin(B, 'state', { cookie: cookieB })).status,
		(await admin(B, 'state', { cookie: cookieA })).status, (await admin(A, 'state', { cookie: cookieB })).status];
	check('a session works at its own client only', sessions.join() === '200,200,401,401', sessions.join());
	check('a password of one client is wrong at the other', (await admin(B, 'login', { method: 'POST', body: { password: passwords.a } })).status === 401);

	console.log('\nAlbums and photo files');
	const album = (await admin(A, 'albums', { method: 'POST', cookie: cookieA, body: { title: 'Only at Anna' } })).data;
	const key = newKey();
	await uploadFiles(A, cookieA, key, 'a');
	const saved = await admin(A, `albums/${album.id}/photos`, { method: 'POST', cookie: cookieA, body: { photos: [{ key, w: 1200, h: 800 }] } });
	const photoId = saved.data?.photos?.[0]?.id;
	check('an album with a photo at one client', photoId > 0 && (await req(A, `/api/album/${album.slug}`)).status === 200
		&& (await req(A, '/api/home')).data.albums.length === 1, saved.text);
	const atB = [(await req(B, `/api/album/${album.slug}`)).status, (await admin(B, `albums/${album.id}`, { cookie: cookieB })).status];
	check('is not at the other: not public, not in a link preview, not in the admin', atB.join() === '404,404'
		&& !(await req(B, `/a/${album.slug}`)).text.includes('Only at Anna') && (await req(B, '/api/home')).data.albums.length === 0 && (await admin(B, 'state', { cookie: cookieB })).data.albums.length === 0, atB.join());
	check('the link preview at its own client names it', (await req(A, `/a/${album.slug}`)).text.includes('Only at Anna'));

	const files = [];
	for (const size of ['t', 'd', 'o']) files.push((await req(A, `/img/${key}/${size}`)).status);
	await sleep(500); // the copies go into the cache after the answer
	const cached = await req(A, `/img/${key}/t`);
	check('its files are served at its client, the second time from the cache', files.join() === '200,200,200' && cached.status === 200
		&& cached.text === 'a'.repeat(64) && /hit/i.test(cached.headers['cf-cache-status'] || ''), `${files} ${cached.headers['cf-cache-status']}`);
	const filesB = [];
	for (const path of [`${key}/t`, `${key}/d`, `${key}/o`, `${key}/o?dl`]) {
		for (const cookie of ['', cookieA, cookieB]) filesB.push((await req(B, `/img/${path}`, { cookie })).status);
	}
	check('none of them at the other client, cached or original, with either session', filesB.join() === '404,404,404,404,404,404,403,403,403,403,403,403', filesB.join());
	const heads = [(await req(A, `/img/${key}/d`, { method: 'HEAD' })).status, (await req(B, `/img/${key}/d`, { method: 'HEAD' })).status];
	check('HEAD on /img: 200 at its client, 404 at the other', heads.join() === '200,404', heads.join());

	// The same key at the other client is another photo in another bucket.
	const albumB = (await admin(B, 'albums', { method: 'POST', cookie: cookieB, body: { title: 'Only at Ben' } })).data;
	await uploadFiles(B, cookieB, key, 'b');
	const savedB = await admin(B, `albums/${albumB.id}/photos`, { method: 'POST', cookie: cookieB, body: { photos: [{ key, w: 1200, h: 800 }] } });
	const bytes = [(await req(A, `/img/${key}/d`)).text, (await req(B, `/img/${key}/d`)).text, (await req(A, `/img/${key}/o`)).text, (await req(B, `/img/${key}/o`)).text];
	check('the same key at both clients: each serves its own file', savedB.data?.photos?.[0]?.id > 0
		&& bytes.join() === ['a', 'b', 'a', 'b'].map(c => c.repeat(64)).join(), bytes.map(b => b.slice(0, 3)).join());
	const removed = await admin(B, 'photos/delete', { method: 'POST', cookie: cookieB, body: { ids: [savedB.data.photos[0].id] } });
	check('deleting it at one client leaves the other\'s', removed.data?.deleted === 1 && (await req(A, `/api/album/${album.slug}`)).data.photos.length === 1
		&& (await req(A, `/img/${key}/o?dl`)).status === 200);

	console.log('\nPrivate folders');
	const unlock = host => req(host, `/api/f/${FOLDER.token}/unlock`, { method: 'POST', body: { password: FOLDER.password } });
	const locked = [(await req(A, `/api/f/${FOLDER.token}`)).status, (await req(B, `/api/f/${FOLDER.token}`)).status];
	const unlockA = await unlock(A);
	const unlockB = await unlock(B);
	const open = (host, cookie) => req(host, `/api/f/${FOLDER.token}`, { cookie }).then(r => r.status);
	const opens = [await open(A, unlockA.cookie), await open(B, unlockA.cookie), await open(B, unlockB.cookie), await open(A, unlockB.cookie)];
	check('the same folder row at both clients: unlocking one leaves the other locked', locked.join() === '401,401' && unlockA.status === 200
		&& unlockB.status === 200 && opens.join() === '200,401,200,401', `${locked} ${unlockA.status} ${unlockB.status} ${opens}`);
	const made = (await admin(A, 'folders', { method: 'POST', cookie: cookieA, body: { title: 'Anna\'s clients' } })).data;
	check('a folder link of one client is nothing at the other', (await req(A, `/api/f/${made.token}`)).status === 200
		&& (await req(B, `/api/f/${made.token}`)).status === 404);

	console.log('\nChange password');
	const next = `anna ${randomBytes(9).toString('hex')}`;
	const change = (current, password, cookie = cookieA) => admin(A, 'password', { method: 'PUT', cookie, body: { current, password } });
	check('with another client\'s session: not logged in', (await change(passwords.a, next, cookieB)).status === 401);
	check('a wrong current password is refused', (await change(passwords.b, next)).status === 403);
	const changed = await change(passwords.a, next);
	const after = [(await admin(A, 'state', { cookie: cookieA })).status, (await admin(A, 'state', { cookie: changed.cookie })).status,
		(await admin(A, 'login', { method: 'POST', body: { password: passwords.a } })).status,
		(await admin(A, 'login', { method: 'POST', body: { password: next } })).status, (await admin(B, 'state', { cookie: cookieB })).status];
	check('the right one changes it: other devices out, this one in, old password out, the other client untouched',
		changed.status === 200 && after.join() === '401,200,401,200,200', `${changed.status} ${after}`);
	cookieA = changed.cookie;

	await ownerChecks({ ownerPassword, cookieA, cookieB, passwordA: next, album, key });

	const own = wrangler('d1 execute test-multi-own --local --command "SELECT (SELECT COUNT(*) FROM settings) + (SELECT COUNT(*) FROM albums) + (SELECT COUNT(*) FROM login_attempts) AS rows_written" --json');
	check('the deployment\'s own database was never written to', /"rows_written":\s*0\b/.test(own), own.slice(0, 300));
}

process.on('SIGINT', () => { stopServer().then(() => process.exit(130)); });
let crashed = null;
try {
	await run();
	if (SERVE && server) {
		console.log(`\n${passed} passed, ${failures.length} failed. The server stays up until Ctrl+C:`);
		console.log(`  http://${P}:${PORT}/owner (OWNER_PASSWORD is in ${join(site, '.dev.vars')}), http://${A}:${PORT}/, http://${B}:${PORT}/`);
		await new Promise(() => {});
	}
} catch (e) {
	crashed = e;
} finally {
	await stopServer();
}
const free = await portFree();
if (crashed) {
	console.error(`\nStopped early: ${crashed.message}`);
	if (serverLog) console.error(`\nServer output:\n${serverLog.slice(-3000)}`);
}
console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) console.log(failures.map(f => `  - ${f}`).join('\n'));
console.log(free ? `Port ${PORT} is free again.` : `Port ${PORT} is still in use: look for a wrangler or workerd process left behind.`);
if (crashed || failures.length || !free) process.exit(1);
