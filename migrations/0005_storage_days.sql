-- For installs created before the daily storage record (used by the optional monthly billing).
-- Apply once: npx wrangler d1 execute <database> --remote --file migrations/0005_storage_days.sql

-- The highest storage size seen on each day ('YYYY-MM-DD' in the billing time zone, UTC without billing),
-- written by each upload save and by the storage recount (run automatically once a day from the admin page).
CREATE TABLE IF NOT EXISTS storage_days (
	day TEXT PRIMARY KEY,
	bytes INTEGER NOT NULL
);
