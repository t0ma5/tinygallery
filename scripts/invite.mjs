#!/usr/bin/env node
// Makes an invite link for one client of a site with several clients (README, "Several clients"):
//   node scripts/invite.mjs <host> --local|--remote [--config path/to/folder]
// The link lets its holder choose the admin password of that host's gallery, once, within 7 days. It also
// resets a forgotten password. A new invite replaces an unused older one.
// Reads CLIENTS and the database names from the wrangler.toml in the folder (default: this project), and writes
// only the SHA-256 of the token into that client's database, so the link exists nowhere but in this output.
// --local or --remote must be given: nothing here guesses which database to write to.
import { spawnSync } from 'node:child_process';
import { createHash, randomInt } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { readClients } from '../lib/clients.js';

const INVITE_DAYS = 7;
const B62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

function stop(message) {
	console.error(message);
	process.exit(1);
}

const args = process.argv.slice(2);
let folder = join(dirname(fileURLToPath(import.meta.url)), '..');
let host = null;
let usage = false;
const places = new Set();
for (let i = 0; i < args.length; i++) {
	if (args[i] === '--local' || args[i] === '--remote') places.add(args[i]);
	else if (args[i] === '--config' && args[i + 1]) folder = resolve(args[++i]);
	else if (args[i].startsWith('-') || host) usage = true;
	else host = args[i].toLowerCase();
}
if (usage || !host || places.size !== 1) {
	stop('Usage: node scripts/invite.mjs <host> --local|--remote [--config path/to/folder]\n'
		+ '  --local writes to the local test database, --remote to the live one. Exactly one of them is required.');
}
const [where] = places;

let toml;
try {
	toml = readFileSync(join(folder, 'wrangler.toml'), 'utf8');
} catch {
	stop(`No wrangler.toml in ${folder}`);
}
// CLIENTS is one line in single quotes, like BILLING: TOML reads that as it is written, with no escapes.
const raw = toml.match(/^CLIENTS\s*=\s*'(.*)'\s*$/m)?.[1];
if (!raw) stop(`No CLIENTS = '...' line in ${join(folder, 'wrangler.toml')}`);
let clients;
try {
	clients = readClients(raw);
} catch (e) {
	stop(`CLIENTS: ${e.message}`);
}
const client = clients.get(host);
if (!client) stop(`"${host}" is not in CLIENTS. Hosts: ${[...clients.keys()].join(', ') || 'none'}`);

// The database name of the client's D1 binding, from its [[d1_databases]] block.
const value = (block, key) => block.match(new RegExp(`^\\s*${key}\\s*=\\s*"([^"]*)"`, 'm'))?.[1];
const database = toml.split(/^\s*\[\[d1_databases\]\]\s*$/m).slice(1)
	.map(part => part.split(/^\s*\[/m)[0])
	.find(block => value(block, 'binding') === client.db);
const name = database && value(database, 'database_name');
if (!name || !/^[A-Za-z0-9_-]+$/.test(name)) stop(`No [[d1_databases]] block with binding = "${client.db}" and a database_name in wrangler.toml`);

const token = Array.from({ length: 32 }, () => B62[randomInt(62)]).join('');
const invite = JSON.stringify({
	hash: createHash('sha256').update(token).digest('hex'),
	expires: Date.now() + INVITE_DAYS * 86400 * 1000,
});
// Through a file: the JSON's quotes do not survive every shell as a command-line argument.
const temp = mkdtempSync(join(tmpdir(), 'tinygallery-invite-'));
const file = join(temp, 'invite.sql');
writeFileSync(file, `INSERT INTO settings (key, value) VALUES ('invite', '${invite}')
	ON CONFLICT(key) DO UPDATE SET value = excluded.value;\n`);
let result;
try {
	// One command line for the shell (npx is a .cmd file on Windows); name and where are checked above.
	result = spawnSync(`npx --yes wrangler@4 d1 execute ${name} ${where} --file "${file}" -y`, {
		cwd: folder,
		shell: true,
		stdio: ['inherit', 'pipe', 'pipe'],
		encoding: 'utf8',
	});
} finally {
	rmSync(temp, { recursive: true, force: true });
}
if (result.status !== 0) {
	process.stderr.write(`${result.stdout || ''}${result.stderr || ''}`);
	stop(`\nThe invite was not saved (wrangler d1 execute ${name} ${where} failed).`);
}

console.log(`Invite for ${host} (${where.slice(2)} database "${name}"), valid for ${INVITE_DAYS} days, works once:\n`);
console.log(`https://${host}/admin#invite=${token}\n`);
console.log('Send it to the client over a channel you trust: whoever opens it first chooses the password.');
