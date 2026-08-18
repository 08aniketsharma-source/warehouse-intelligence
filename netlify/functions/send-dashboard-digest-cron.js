// Scheduled wrapper — runs on the cron defined in netlify.toml
// (every 15 min UTC, Mon–Fri, 4–13 UTC = covers Berlin morning).
// The runDigest core enforces:
//   - weekday-only (defence-in-depth even though cron does too)
//   - per-day dedup (won't double-send if the cron ticks twice)
//   - time-gating (only sends when Berlin time has reached the user's configured time)

const { runDigest } = require('./lib/digest-sender');

exports.handler = async () => {
    try {
        const result = await runDigest({ scheduled: true });
        // Surface in Netlify function logs for observability
        console.log('[digest-cron]', JSON.stringify(result));
        return {
            statusCode: 200,
            body: JSON.stringify(result)
        };
    } catch (e) {
        console.error('[digest-cron] fatal:', e);
        return {
            statusCode: 500,
            body: JSON.stringify({ ok: false, error: e.message })
        };
    }
};
