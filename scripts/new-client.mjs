#!/usr/bin/env node
// Adds a client to a site with several clients (README, "Several clients"), from nothing to an invite link:
//   node scripts/new-client.mjs <name> --config path/to/folder [--title "Maria"] [--dry-run]
//   node scripts/new-client.mjs --deploy --config path/to/folder      (only deploys the folder)
// The folder holds wrangler.toml with a CLIENTS line, and new-client.json: { "domain", "account_id", "zone_id",
// "location" }. location is where the visitors are (weur, eeur, enam, wnam, apac or oc): without it Cloudflare puts
// the database and the bucket near the computer this runs on, and neither can be moved later.
// The gallery gets <name>.<domain>, its images img-<name>.<domain>.
//
// It never deletes or empties anything, and can be run again after a failure: what is there already is used,
// but a database or bucket that has something in it and belongs to no client here stops it.
//
// Two logins: wrangler's own for the database, the bucket and the deploy, and an API token for the two things
// wrangler cannot do (Cloudflare Pages: Edit; and on this one zone, DNS: Edit and Zone: Read). The token is read from the
// GALLERY_API_TOKEN variable or the file cloudflare-token.txt in the folder, and is never printed.
import { spawnSync } from 'node:child_process';
import { cpSync, copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readClients } from '../lib/clients.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const API = 'https://api.cloudflare.com/client/v4';
const NAME = /^[a-z0-9](?:[a-z0-9-]{0,28}[a-z0-9])?$/;
// Names that mean something else on a domain, or would look like the site's own.
const RESERVED = ['www', 'mail', 'smtp', 'imap', 'ftp', 'ns1', 'ns2', 'api', 'cdn', 'img', 'admin', 'owner', 'panel'];
// Cloudflare's limit for one variable.
const MAX_VARIABLE = 5000;
const FREE_DATABASES = 10;
const LOCATIONS = ['weur', 'eeur', 'enam', 'wnam', 'apac', 'oc'];

export class Stop extends Error {}

/* wrangler.toml */

const CLIENTS_LINE = /^CLIENTS\s*=\s*'(.*)'[ \t]*$/m;

export function clientsOf(toml) {
	const raw = toml.match(CLIENTS_LINE)?.[1];
	if (raw === undefined) throw new Stop("wrangler.toml has no CLIENTS = '...' line. For a site without clients yet, add CLIENTS = '{}' under [vars].");
	try {
		return { list: JSON.parse(raw), clients: readClients(raw) };
	} catch (e) {
		throw new Stop(`CLIENTS in wrangler.toml: ${e.message}`);
	}
}

// The file with the client's entry and its two bindings added. Checked like the site itself checks it.
export function addClient(toml, { name, title, host, imageHost, databaseId }) {
	const { list } = clientsOf(toml);
	const binding = name.toUpperCase().replace(/-/g, '_');
	const db = `DB_${binding}`;
	const photos = `PHOTOS_${binding}`;
	if (new RegExp(`^\\s*binding\\s*=\\s*"(?:${db}|${photos})"`, 'm').test(toml)) throw new Stop(`wrangler.toml already has a binding ${db} or ${photos}`);
	if (toml.includes(`"${databaseId}"`)) throw new Stop(`wrangler.toml already uses the database ${databaseId}`);
	list[host] = { id: name, db, photos, name: title, img: `https://${imageHost}` };
	// TOML's single quotes know no escapes, so an apostrophe in a name is written the JSON way.
	const raw = JSON.stringify(list).replace(/'/g, '\\u0027');
	if (Buffer.byteLength(raw) > MAX_VARIABLE) throw new Stop(`CLIENTS would be longer than the ${MAX_VARIABLE} bytes Cloudflare allows for a variable`);
	const next = toml.replace(CLIENTS_LINE, () => `CLIENTS = '${raw}'`).trimEnd() + `

[[d1_databases]]
binding = "${db}"
database_name = "gallery-${name}"
database_id = "${databaseId}"

[[r2_buckets]]
binding = "${photos}"
bucket_name = "gallery-${name}"
`;
	clientsOf(next);
	return next;
}

/* The outside world, replaced by pretend ones in the tests */

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Runs wrangler in the folder and answers its output. Every argument comes from checked names, ids and paths.
function wranglerIn(folder) {
	return (args, { quiet = false, may = false } = {}) => {
		const r = spawnSync(`npx --yes wrangler@4 ${args}`, {
			cwd: folder, shell: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, WRANGLER_HIDE_BANNER: 'true' },
		});
		if (r.status !== 0 && !may) throw new Stop(`wrangler ${args.split(' --')[0]} failed:\n${quiet ? '' : r.stdout || ''}${r.stderr || ''}`);
		return r.status === 0 ? r.stdout || '' : null;
	};
}

// The status of an address, or 0 when it does not answer. The name is looked up at 1.1.1.1 first: asking this
// computer too early would make it remember for minutes that the name does not exist.
async function statusOf(url) {
	try {
		const { hostname } = new URL(url);
		const dns = await fetch(`https://cloudflare-dns.com/dns-query?name=${hostname}&type=A`, { headers: { accept: 'application/dns-json' } });
		if (!(await dns.json()).Answer?.length) return 0;
		return (await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(10000) })).status;
	} catch {
		return 0;
	}
}

/* Deploy: the code of this project with the folder's own settings, favicon.ico and icons/ (clients' tab icons) */

export function deploy(folder, project, wrangler) {
	for (const part of ['public', 'functions', 'lib']) {
		rmSync(join(folder, part), { recursive: true, force: true });
		cpSync(join(root, part), join(folder, part), { recursive: true });
	}
	if (existsSync(join(folder, 'favicon.ico'))) copyFileSync(join(folder, 'favicon.ico'), join(folder, 'public', 'favicon.ico'));
	if (existsSync(join(folder, 'icons'))) cpSync(join(folder, 'icons'), join(folder, 'public', 'icons'), { recursive: true });
	for (const [host, c] of clientsOf(readFileSync(join(folder, 'wrangler.toml'), 'utf8')).clients) {
		if (c.icon && !existsSync(join(folder, 'public', c.icon))) throw new Stop(`${host}: there is no file ${c.icon} in ${folder}. Nothing was deployed.`);
	}
	const out = wrangler(`pages deploy --project-name ${project} --branch main --commit-dirty=true --commit-message Deploy`);
	if (!/_routes\.json/.test(out)) throw new Stop('The deploy did not say "Uploading _routes.json": check it in the dashboard.');
}

/* A new client */

export async function newClient({ name, title, folder, dryRun = false }, world) {
	const { wrangler, api, status, wait, say, readToml, writeToml, runDeploy, invite, config } = world;
	if (!NAME.test(name)) throw new Stop('The name is 1 to 30 lowercase letters, digits or dashes: it becomes the address');
	if (RESERVED.includes(name) || name.startsWith('img-')) throw new Stop(`"${name}" is not a good name for a client: it is used for something else`);
	if (!title.trim() || title.length > 60) throw new Stop('The site name must be 1 to 60 characters');
	if (!LOCATIONS.includes(config.location)) throw new Stop(`new-client.json needs "location", where the visitors are: ${LOCATIONS.join(', ')}`);
	const host = `${name}.${config.domain}`;
	const imageHost = `img-${name}.${config.domain}`;
	const resource = `gallery-${name}`;
	const toml = readToml();
	const project = toml.match(/^name\s*=\s*"([a-z0-9-]+)"/m)?.[1];
	if (!project) throw new Stop('wrangler.toml has no name = "..." line');
	const { clients } = clientsOf(toml);
	const listed = clients.get(host);
	if (!listed && [...clients.values()].some(c => c.id === name)) throw new Stop(`Another host already has the id "${name}"`);
	if (toml.match(/^OWNER_HOST\s*=\s*"([^"]*)"/m)?.[1] === host) throw new Stop(`${host} is the owner panel's address`);

	// Everything that can be a reason to stop is looked at before anything is made.
	say(`Client "${title}" (${name}): ${host}, images on ${imageHost}, project ${project}, location ${config.location}`);
	const target = `${project}.pages.dev`;
	const zone = await api('GET', `/zones/${config.zone_id}`);
	if (zone.name !== config.domain || zone.account?.id !== config.account_id) throw new Stop('new-client.json: domain, zone_id and account_id do not belong together');
	const recordsOf = async h => (await api('GET', `/zones/${config.zone_id}/dns_records?name=${h}`)).filter(r => r.name === h);
	const records = await recordsOf(host);
	const ours = records.length === 1 && records[0].type === 'CNAME' && records[0].content === target && records[0].proxied;
	if (records.length && !ours) throw new Stop(`${host} already has a DNS record for something else. Nothing was changed.`);
	const imageRecords = await recordsOf(imageHost);
	const domains = await api('GET', `/accounts/${config.account_id}/pages/projects/${project}/domains`);
	const attached = domains.some(d => d.name === host);

	const databases = JSON.parse(wrangler('d1 list --json'));
	let database = databases.find(d => d.name === resource);
	if (!database && databases.length >= FREE_DATABASES) {
		throw new Stop(`This account has ${databases.length} databases, and the free plan allows ${FREE_DATABASES}. Remove one you do not need, or use Workers Paid.`);
	}
	const hasBucket = new RegExp(`^name:\\s+${resource}\\s*$`, 'm').test(wrangler('r2 bucket list'));
	if (imageRecords.length && !hasBucket) throw new Stop(`${imageHost} already has a DNS record for something else. Nothing was changed.`);
	if (!listed) {
		// Left from a run that stopped halfway: fine while empty. Anything else is someone's.
		if (database) {
			const tables = JSON.parse(wrangler(`d1 execute ${resource} --remote --json --command "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'photos'"`));
			if (tables[0].results.length) {
				const used = JSON.parse(wrangler(`d1 execute ${resource} --remote --json --command "SELECT (SELECT COUNT(*) FROM albums) + (SELECT COUNT(*) FROM settings) AS n"`));
				if (used[0].results[0].n) throw new Stop(`The database ${resource} exists and is not empty, but no client here uses it. Nothing was changed.`);
			}
		}
		if (hasBucket) {
			const info = JSON.parse(wrangler(`r2 bucket info ${resource} --json`));
			if (Number(String(info.object_count).replace(/\D/g, ''))) throw new Stop(`The bucket ${resource} exists and is not empty, but no client here uses it. Nothing was changed.`);
		}
	}
	const steps = [
		[database, `database ${resource}`],
		[hasBucket, `bucket ${resource}`],
		[imageRecords.length, `image address ${imageHost}`],
		[listed, 'entry and bindings in wrangler.toml'],
		[attached, `${host} on the Pages project`],
		[ours, `DNS record ${host} to ${target}`],
	];
	for (const [there, what] of steps) say(`  ${there ? 'there already' : 'to do        '}  ${what}`);
	if (dryRun) {
		say('Dry run: nothing was changed.');
		return null;
	}

	if (!database) {
		say('Creating the database');
		wrangler(`d1 create ${resource} --location ${config.location}`);
		database = JSON.parse(wrangler('d1 list --json')).find(d => d.name === resource);
		if (!database) throw new Stop(`The database ${resource} was made but is not in the list yet. Run this again.`);
	}
	// Only makes what is missing, so running it again changes nothing.
	wrangler(`d1 execute ${resource} --remote --file "${join(root, 'schema.sql')}" -y`);
	if (!hasBucket) {
		say('Creating the bucket');
		wrangler(`r2 bucket create ${resource} --location ${config.location}`);
	}
	if (!imageRecords.length) {
		say('Connecting the image address');
		wrangler(`r2 bucket domain add ${resource} --domain ${imageHost} --zone-id ${config.zone_id} --force`);
	}

	// The bucket is public on its address, and only the zone's firewall rule keeps originals from being fetched
	// there. So the rule is tried out while the bucket is empty, before the client can put anything in it.
	say('Checking that originals are blocked on the image address (can take a few minutes)');
	const key = 'A'.repeat(20);
	const image = path => status(`https://${imageHost}/${key}/${path}`);
	let seen = [];
	for (let i = 0; i < 40; i++) {
		seen = [await image('t'), await image('o'), await image('t?x=1')];
		if (seen.join() === '404,403,403') break;
		// The address works and lets an original through: waiting does not help.
		if (seen[0] === 404 && seen[1] === 404 && i > 5) break;
		await wait(6000);
	}
	if (seen.join() !== '404,403,403') {
		throw new Stop(`The image address is not protected (thumbnail ${seen[0]}, original ${seen[1]}, with a query ${seen[2]}; expected 404, 403, 403).
The client was NOT added. Check the zone's firewall rule covers ${imageHost} (README, "Image domain"), then run this again.`);
	}

	if (!listed) {
		say('Adding the client to wrangler.toml');
		writeToml(addClient(toml, { name, title: title.trim(), host, imageHost, databaseId: database.uuid }));
	}
	say('Deploying');
	runDeploy(project);

	if (!attached) {
		say(`Connecting ${host}`);
		await api('POST', `/accounts/${config.account_id}/pages/projects/${project}/domains`, { name: host });
	}
	if (!ours) await api('POST', `/zones/${config.zone_id}/dns_records`, { type: 'CNAME', name: host, content: target, proxied: true, ttl: 1 });

	say('Waiting for the gallery to answer (can take a few minutes)');
	let up = 0;
	for (let i = 0; i < 60 && up !== 200; i++) {
		up = await status(`https://${host}/api/home`);
		if (up !== 200) await wait(6000);
	}
	if (up !== 200) throw new Stop(`https://${host}/api/home answers ${up || 'nothing'} so far. A certificate can take longer: run this again in a few minutes.`);
	const secret = await status(`https://${host}/api/admin/state`);
	if (secret !== 401) throw new Stop(`https://${host}/api/admin/state answers ${secret}, not 401. Look at this before you invite anyone.`);

	say(`The gallery is up: https://${host}/`);
	return invite(host);
}

/* Command line */

async function main() {
	const args = process.argv.slice(2);
	const opts = { dryRun: false };
	let folder = null;
	let onlyDeploy = false;
	for (let i = 0; i < args.length; i++) {
		if (args[i] === '--config' && args[i + 1]) folder = resolve(args[++i]);
		else if (args[i] === '--title' && args[i + 1]) opts.title = args[++i];
		else if (args[i] === '--dry-run') opts.dryRun = true;
		else if (args[i] === '--deploy') onlyDeploy = true;
		else if (args[i].startsWith('-') || opts.name) throw new Stop(`Not understood: ${args[i]}`);
		else opts.name = args[i];
	}
	if (!folder || onlyDeploy === Boolean(opts.name)) {
		throw new Stop('Usage: node scripts/new-client.mjs <name> --config path/to/folder [--title "Site name"] [--dry-run]\n'
			+ '       node scripts/new-client.mjs --deploy --config path/to/folder');
	}
	if (folder === resolve(root)) throw new Stop('Use a folder of its own, not this project: the client list does not belong in the code');
	const file = join(folder, 'wrangler.toml');
	const readToml = () => {
		if (!existsSync(file)) throw new Stop(`No wrangler.toml in ${folder}`);
		return readFileSync(file, 'utf8');
	};
	const wrangler = wranglerIn(folder);
	const say = line => console.log(line);

	if (onlyDeploy) {
		const toml = readToml();
		clientsOf(toml);
		deploy(folder, toml.match(/^name\s*=\s*"([a-z0-9-]+)"/m)[1], wrangler);
		return say('Deployed.');
	}

	const settings = join(folder, 'new-client.json');
	if (!existsSync(settings)) throw new Stop(`No new-client.json in ${folder}: { "domain": "example.com", "account_id": "...", "zone_id": "...", "location": "eeur" }`);
	const config = JSON.parse(readFileSync(settings, 'utf8'));
	if (!/^[a-z0-9.-]+$/.test(config.domain) || ![config.account_id, config.zone_id].every(id => /^[0-9a-f]{32}$/.test(id))) {
		throw new Stop('new-client.json needs domain, account_id and zone_id');
	}
	const tokenFile = join(folder, 'cloudflare-token.txt');
	const token = (process.env.GALLERY_API_TOKEN || (existsSync(tokenFile) ? readFileSync(tokenFile, 'utf8') : '')).trim();
	if (!token) throw new Stop(`No API token: put it in ${tokenFile} or in GALLERY_API_TOKEN`);

	const link = await newClient({ title: opts.name[0].toUpperCase() + opts.name.slice(1), ...opts, folder }, {
		config, wrangler, say, readToml, status: statusOf, wait: sleep,
		writeToml: text => {
			copyFileSync(file, `${file}.bak`);
			writeFileSync(file, text);
		},
		runDeploy: project => deploy(folder, project, wrangler),
		api: async (method, path, body) => {
			const res = await fetch(API + path, {
				method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body),
			});
			const data = await res.json().catch(() => null);
			if (!data?.success) {
				throw new Stop(`Cloudflare refused ${method} ${path.split('?')[0]} (${res.status}): ${(data?.errors || []).map(e => e.message).join('; ') || 'no reason given'}`);
			}
			return data.result;
		},
		invite: host => {
			const r = spawnSync(process.execPath, [join(root, 'scripts', 'invite.mjs'), host, '--remote', '--config', folder], { encoding: 'utf8' });
			if (r.status !== 0) throw new Stop(`The client is ready, but the invite failed. Make one in the owner panel.\n${r.stderr || ''}`);
			return r.stdout;
		},
	});
	if (link) say(`\n${link}\nPrice, storage limit and status: in the owner panel.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	main().catch(e => {
		console.error(e instanceof Stop ? `\nStopped: ${e.message}` : e);
		process.exitCode = 1;
	});
}
