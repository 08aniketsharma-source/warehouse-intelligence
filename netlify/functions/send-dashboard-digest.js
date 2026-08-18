// HTTP-callable wrapper. Used by the dashboard's "Send test now" button
// and for ad-hoc manual sends via curl. The cron runs through a separate
// scheduled function (send-dashboard-digest-cron.js) because Netlify's
// scheduled functions cannot also be invoked via HTTP.

const { runDigest } = require('./lib/digest-sender');

exports.handler = async (event) => {
    // CORS preflight
    if (event.httpMethod === 'OPTIONS') {
        return {
            statusCode: 204,
            headers: {
                'Access-Control-Allow-Origin': '*',
                'Access-Control-Allow-Methods': 'POST, OPTIONS',
                'Access-Control-Allow-Headers': 'Content-Type'
            }
        };
    }

    let payload = {};
    try { payload = JSON.parse(event.body || '{}'); } catch (e) { /* ignore */ }

    const result = await runDigest({
        test: payload.test === true,
        scheduled: false,
        dashboard: payload.dashboard || null
    });

    // 200 if anything sent or all skipped cleanly; 207 if mixed; 500 on hard error.
    let status = 200;
    if (result.error) status = 500;
    else if (result.results && result.results.some(r => r.error)) status = 207;

    return {
        statusCode: status,
        headers: {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*'
        },
        body: JSON.stringify(result, null, 2)
    };
};
