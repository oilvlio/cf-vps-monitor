# Ordinary history tables

The four history tables (`records`, `ping_snapshots`, `host_rollup`,
`ping_rollup`) are ordinary PostgreSQL tables. Ping uses six-minute
summaries; Host keeps thirty-minute summaries and defaults to 720h raw.
Both host and Ping keep watermark advancement, dirty buckets and late recomputation.

## Upgrade

Deploying `1_schema.sql` over the partitioned layout **clears all four history
tables once**. No data is copied. Clients, tasks, settings, audit logs and
`traffic_daily` are retained. Replaying migrations over the new heap layout
does not clear newly collected history. This upgrade needs a maintenance window;
do not run an old Worker concurrently with schema replacement.

The six-minute Ping upgrade preserves existing history. `bucket_sec` tags old
half-hour summaries, resets only Ping's build cursor and rebuilds retained raw
into six-minute buckets. An old bucket is replaced only when its entire range
can be rebuilt; summaries older than raw remain readable. Migration replay is
idempotent. The Monitor planner temporarily respects the legacy resolution for
windows reaching these old summaries.

## Reading

The points budget determines requested precision, without a seven-day/hourly
cutoff. Ping requests coarser than six minutes use complete summary multiples;
finer requests read raw while available. Expired raw forces the available summary
resolution. A single SQL statement reads valid completed summaries and fills
uncovered six-minute slots from raw via the `(client,time)` primary key. Dirty
buckets, partial query edges and the newest two-hour buffer read raw, without
double counting covered slots. Missing data is not padded to fill the budget.
Larger buckets merge percentiles approximately, weighted by successful samples;
counts, sums and extrema remain additive. Host retains its own thirty-minute tier.
Retention settings and sampling intervals are not changed by this upgrade.

Host's raw-only aggregate shortcut requires both the configured raw retention
and this client's earliest raw sample to reach the window start (allowing one
sampling interval). Extending retention does not recreate expired raw rows:
until raw has accumulated, the mixed query continues reading retained rollups.
`/records/load` and Ping chart/statistics RPCs keep their mixed read plans;
additional raw-only shortcuts are performance optimizations, not required for
correct results.

## Retention

`cfm_history_prune` deletes at most 5,000 expired rows per node per table per
invocation, using existing primary keys. There are no additional time indexes,
inner retry loops, backlog scans, time budgets or continuation fields. A single
transaction advisory lock prevents re-entry. Both raw families wait for their
watermark minus two hours. Builders prune after advancing their watermark;
later scheduled passes naturally continue any capped deletion.

`deleted_rows` and `deleted` report total and per-table row deletion. The status
RPC reports retention boundaries, rollup state and the last completed prune.
The internal `history_last_prune` setting is excluded from public and admin
settings projections. It is returned only by the server-side maintenance RPC
and administrator deep health diagnostics. Application backup/export endpoints
have been removed.
Partition functions, state tables, fixture builders and runway UI are removed.
Capacity protection uses exact `count(*)` totals across all four history tables,
with `record_high_watermark_rows` defaulting to 700,000. The old byte setting is
retired. Relation bytes remain diagnostic only; DELETE does not immediately
return allocated bytes to disk. Default autovacuum settings are retained.
Do not schedule VACUUM FULL or table rewrites in request/Cron transactions.
