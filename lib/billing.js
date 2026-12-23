// Monthly storage billing, optional: on only when BILLING is set in wrangler.toml, for example
//   BILLING = '{"vat": 25.5, "timezone": "Europe/Helsinki", "rates": [{"from": "2026-11", "per_gb": 0.15}, {"from": "2027-01", "per_gb": 0.20}]}'
// A month costs: its highest stored size, rounded up to a whole GB (1 GB = 1,000,000,000 bytes),
// times the price per GB of that month, plus VAT. Net and VAT are each rounded up to the cent.

const GB = 1e9;

// The billing settings, or null when billing is off or the setting is not valid.
export function billingConfig(env) {
	if (!env.BILLING) return null;
	try {
		const c = typeof env.BILLING === 'string' ? JSON.parse(env.BILLING) : env.BILLING;
		const rates = (c.rates || [])
			.filter(r => /^\d{4}-\d{2}$/.test(r.from) && Number(r.per_gb) >= 0)
			.sort((a, b) => a.from.localeCompare(b.from));
		if (!rates.length) return null;
		return { vat: Number(c.vat) || 0, timezone: c.timezone || 'UTC', rates };
	} catch {
		return null;
	}
}

// Calendar day 'YYYY-MM-DD' of a moment in the billing time zone (UTC without billing).
export function dayOf(env, ms = Date.now()) {
	const timeZone = billingConfig(env)?.timezone || 'UTC';
	try {
		return new Date(ms).toLocaleDateString('en-CA', { timeZone });
	} catch {
		return new Date(ms).toISOString().slice(0, 10);
	}
}

// Amounts in whole cents (net, tax = VAT, total). Rates and VAT are turned into integers first, so 0.15 × 4 is
// exactly 60 cents: 4 GB at €0.15 with 25.5% VAT is 60 + 16 = 76 cents.
export function price(peakBytes, perGb, vat) {
	const gb = Math.ceil(peakBytes / GB - 1e-12);
	const net = Math.ceil((gb * Math.round(perGb * 10000)) / 100);
	const tax = Math.ceil((net * Math.round(vat * 10)) / 1000);
	return { gb, net, tax, total: net + tax };
}

const nextMonth = m => {
	const [y, mo] = m.split('-').map(Number);
	return mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`;
};

// One row per month, newest first, from the first rate's month to the month of `today`.
// days: [{ day, bytes, closing }] sorted by day: the highest size recorded on each day, and the last one (closing;
// rows from before it was recorded have none, and their highest size stands in). A month's peak is its highest
// day, or the size it started with when that is higher. It starts with the closing size of the last day recorded
// before it, not that day's highest: what was removed on that day is not carried into the new month.
export function billingMonths(config, days, today) {
	const rows = [];
	const thisMonth = today.slice(0, 7);
	for (let m = config.rates[0].from; m <= thisMonth; m = nextMonth(m)) {
		const before = days.filter(d => d.day < `${m}-01`).at(-1);
		const start = before && (before.closing ?? before.bytes);
		const inMonth = days.filter(d => d.day.startsWith(m));
		let peak = null;
		for (const d of inMonth) if (!peak || d.bytes > peak.bytes) peak = d;
		if (before && (!peak || start > peak.bytes)) peak = { day: before.day, bytes: start, carried: true };
		const rate = config.rates.filter(r => r.from <= m).at(-1);
		rows.push({
			month: m,
			current: m === thisMonth,
			peak: peak && { bytes: peak.bytes, day: peak.day, carried: Boolean(peak.carried) },
			per_gb: rate.per_gb,
			vat: config.vat,
			...(peak ? price(peak.bytes, rate.per_gb, config.vat) : { gb: null, net: null, tax: null, total: null }),
		});
	}
	return rows.reverse();
}
