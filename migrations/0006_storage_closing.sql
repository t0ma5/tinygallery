-- For installs created before the daily storage record kept each day's closing size.
-- Apply once, before deploying the version that uses it:
-- npx wrangler d1 execute <database> --remote --file migrations/0006_storage_closing.sql

-- The last size recorded on each day. A month's billing starts from the closing size of the last day before it,
-- so photos removed on that day are not carried into the new month (bytes is the day's highest size).
-- Empty for rows written by an older version, where the highest size stands in.
ALTER TABLE storage_days ADD COLUMN closing INTEGER;
UPDATE storage_days SET closing = bytes;
