// Checks of scripts/new-client.mjs against a pretend Cloudflare: nothing here leaves this computer. Run as part
// of test-lib.mjs.
import { newClient, addClient, clientsOf, Stop } from './new-client.mjs';

const ACCOUNT = 'a'.repeat(32);
const ZONE = 'b'.repeat(32);
const TOML = `name = "galleries"
pages_build_output_dir = "./public"

[vars]
OWNER_HOST = "panel.example.com"
CLIENTS = '{}'

[[d1_databases]]
binding = "OWNER_DB"
database_name = "gallery-owner"
database_id = "owner-id"
`;

// A pretend account. blocked: whether the firewall rule covers new image addresses.
function account({ blocked = true, databases = ['gallery-owner'], failAt = '' } = {}) {
	const s = { toml: TOML, dbs: databases.map(name => ({ name, uuid: `${name}-id` })), buckets: {}, rows: {}, tables: {}, images: [], dns: [], domains: [], did: [], said: [], invites: 0 };
	const did = what => {
		if (failAt && what.startsWith(failAt)) throw new Stop(`pretend failure at ${what}`);
		s.did.push(what);
	};
	s.world = {
		config: { domain: 'example.com', account_id: ACCOUNT, zone_id: ZONE, location: 'eeur' },
		say: line => s.said.push(line),
		wait: async () => {},
		readToml: () => s.toml,
		writeToml: text => { did('toml'); s.toml = text; },
		runDeploy: project => did(`deploy ${project}`),
		invite: async host => { did('invite'); s.invites++; return `https://${host}/admin#invite=x`; },
		wrangler: args => {
			let m;
			if (args === 'd1 list --json') return JSON.stringify(s.dbs);
			if (args === 'r2 bucket list') return Object.keys(s.buckets).map(b => `name:           ${b}\ncreation_date:  x\n`).join('\n');
			if ((m = args.match(/^r2 bucket info (\S+) --json$/))) return JSON.stringify({ object_count: s.buckets[m[1]] });
			if ((m = args.match(/^d1 execute (\S+) --remote --json .*sqlite_master/))) return JSON.stringify([{ results: s.tables[m[1]] ? [{ name: 'photos' }] : [] }]);
			if ((m = args.match(/^d1 execute (\S+) --remote --json /))) return JSON.stringify([{ results: [{ n: s.rows[m[1]] || 0 }] }]);
			if ((m = args.match(/^d1 create (\S+) --location eeur$/))) { did('database'); s.dbs.push({ name: m[1], uuid: `${m[1]}-id` }); return ''; }
			if ((m = args.match(/^d1 execute (\S+) --remote --file /))) { did('schema'); s.tables[m[1]] = true; return ''; }
			if ((m = args.match(/^r2 bucket create (\S+) --location eeur$/))) { did('bucket'); s.buckets[m[1]] = '0'; return ''; }
			if ((m = args.match(/^r2 bucket domain add (\S+) --domain (\S+) /))) { did('image'); s.images.push(m[2]); s.dns.push({ name: m[2], type: 'CNAME', content: 'r2' }); return ''; }
			throw new Error(`unexpected wrangler ${args}`);
		},
		api: async (method, path, body) => {
			if (method === 'GET' && path === `/zones/${ZONE}`) return { name: 'example.com', account: { id: ACCOUNT } };
			if (method === 'GET' && path.includes('/dns_records?name=')) return s.dns.filter(r => r.name === path.split('=')[1]);
			if (method === 'GET' && path.endsWith('/domains')) return s.domains;
			if (method === 'POST' && path.endsWith('/domains')) { did('domain'); return s.domains.push(body); }
			if (method === 'POST' && path.endsWith('/dns_records')) { did('dns'); return s.dns.push(body); }
			throw new Error(`unexpected ${method} ${path}`);
		},
		status: async url => {
			const u = new URL(url);
			if (s.images.includes(u.hostname)) return blocked && (!u.pathname.endsWith('/t') || u.search) ? 403 : 404;
			if (!s.dns.some(r => r.name === u.hostname) || !s.domains.some(d => d.name === u.hostname)) return 0;
			if (!clientsOf(s.toml).clients.has(u.hostname)) return 404;
			return u.pathname === '/api/home' ? 200 : 401;
		},
	};
	return s;
}

const run = (s, opts = {}) => newClient({ name: 'maria', title: 'Maria', ...opts }, s.world).then(link => ({ link }), e => {
	if (!(e instanceof Stop)) throw e;
	return { stopped: e.message };
});

export async function runNewClientChecks(check) {
	console.log('\nNew client script (pretend Cloudflare)');
	const s = account();
	const first = await run(s);
	const c = clientsOf(s.toml).clients.get('maria.example.com');
	check('a new client from nothing to an invite link, in the safe order', first.link === 'https://maria.example.com/admin#invite=x'
		&& s.did.join() === 'database,schema,bucket,image,toml,deploy galleries,domain,dns,invite', `${first.stopped} ${s.did}`);
	check('its entry has its own database, bucket and image address', c?.id === 'maria' && c.db === 'DB_MARIA' && c.photos === 'PHOTOS_MARIA'
		&& c.img === 'https://img-maria.example.com' && s.toml.includes('database_id = "gallery-maria-id"') && s.toml.includes('bucket_name = "gallery-maria"'));
	check('the DNS record goes through Cloudflare to the project', s.dns.some(r => r.name === 'maria.example.com' && r.content === 'galleries.pages.dev' && r.proxied));
	const before = s.toml;
	s.did.length = 0;
	const again = await run(s);
	check('run again: nothing is made twice', Boolean(again.link) && s.toml === before && s.did.join() === 'schema,deploy galleries,invite', s.did.join());
	await run(s, { name: 'jan', title: "Jan's \"best\" photos" });
	check('a second client, with quotes in the name', clientsOf(s.toml).clients.size === 2 && clientsOf(s.toml).clients.get('jan.example.com').name === "Jan's \"best\" photos"
		&& s.toml.includes("binding = \"OWNER_DB\"") && s.toml.includes('DB_MARIA'));

	const dry = account();
	check('--dry-run changes nothing', (await run(dry, { dryRun: true })).link === null && dry.did.length === 0 && dry.toml === TOML);

	const open = account({ blocked: false });
	const refused = await run(open);
	check('originals not blocked: stops, and the client is not added', /not protected/.test(refused.stopped) && open.toml === TOML && open.did.join() === 'database,schema,bucket,image', open.did.join());

	const resumed = [];
	for (const failAt of ['schema', 'bucket', 'image', 'toml', 'deploy', 'domain', 'dns', 'invite']) {
		const half = account({ failAt });
		const failed = await run(half);
		// The same account, working now.
		const ok = account();
		Object.assign(ok, { toml: half.toml, dbs: half.dbs, buckets: half.buckets, tables: half.tables, images: half.images, dns: half.dns, domains: half.domains });
		const second = await run(ok);
		resumed.push(Boolean(failed.stopped && second.link && clientsOf(ok.toml).clients.size === 1 && ok.dbs.length === 2));
	}
	check('stopped at any step, a second run finishes it', resumed.every(Boolean), resumed.join());

	const cases = {
		'a full database': [a => { a.dbs.push({ name: 'gallery-maria', uuid: 'x' }); a.tables['gallery-maria'] = true; a.rows['gallery-maria'] = 3; }, /not empty/],
		'a full bucket': [a => { a.buckets['gallery-maria'] = '6 825'; }, /not empty/],
		'another DNS record': [a => { a.dns.push({ name: 'maria.example.com', type: 'A', content: '192.0.2.1' }); }, /DNS record/],
		'another record on the image address': [a => { a.dns.push({ name: 'img-maria.example.com', type: 'A', content: '192.0.2.1' }); }, /DNS record/],
		'ten databases': [a => { while (a.dbs.length < 10) a.dbs.push({ name: `other-${a.dbs.length}`, uuid: `${a.dbs.length}` }); }, /free plan/],
		'the wrong zone': [a => { a.world.config.domain = 'example.org'; }, /do not belong together/],
		'no location': [a => { delete a.world.config.location; }, /location/],
		'a broken CLIENTS': [a => { a.toml = TOML.replace("'{}'", "'{'"); }, /CLIENTS/],
	};
	for (const [what, [prepare, reason]] of Object.entries(cases)) {
		const a = account();
		prepare(a);
		const toml = a.toml;
		const r = await run(a);
		check(`${what} stops it before anything is made`, reason.test(r.stopped) && a.did.length === 0 && a.toml === toml, r.stopped);
	}
	const names = [];
	for (const name of ['www', 'owner', 'panel', 'img-x', 'Maria', '-a', 'a b', 'a;b', 'a'.repeat(31), '']) names.push(Boolean((await run(account(), { name })).stopped));
	check('bad and reserved names are refused', names.every(Boolean), names.join());

	let full = TOML;
	let stopped = '';
	for (let i = 0; i < 100 && !stopped; i++) {
		try {
			full = addClient(full, { name: `client-${i}`, title: `Client ${i}`, host: `client-${i}.example.com`, imageHost: `img-client-${i}.example.com`, databaseId: `id-${i}` });
		} catch (e) { stopped = e.message; }
	}
	check('a list longer than a Cloudflare variable is refused', /5000 bytes/.test(stopped) && clientsOf(full).clients.size > 15, `${clientsOf(full).clients.size}`);
}
