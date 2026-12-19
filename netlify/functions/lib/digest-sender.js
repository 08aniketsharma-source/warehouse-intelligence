// Core logic for the email digest. Pure module — used by both the HTTP
// function (send-dashboard-digest.js) and the cron wrapper
// (send-dashboard-digest-cron.js). No external deps; uses native fetch.

const FIREBASE_BASE = process.env.FIREBASE_DB_URL
    || 'https://warehouse-space-dashboard-default-rtdb.europe-west1.firebasedatabase.app';
const DASHBOARD_URL = process.env.DASHBOARD_URL
    || 'https://warehousespacedashboard.shoplcdashboards.de';
const FROM_ADDR = process.env.DIGEST_FROM
    || 'Warehouse Intelligence <finance@shoplcdashboards.de>';
const RESEND_API_KEY = process.env.RESEND_API_KEY;
const QC_BASE = 'https://quickchart.io/chart';

// ─── Firebase REST helpers ───────────────────────────────────────────
async function fbGet(path) {
    const r = await fetch(`${FIREBASE_BASE}/${path}.json`);
    if (!r.ok) throw new Error(`Firebase GET ${path}: ${r.status} ${r.statusText}`);
    return r.json();
}
async function fbSet(path, data) {
    const r = await fetch(`${FIREBASE_BASE}/${path}.json`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data)
    });
    if (!r.ok) throw new Error(`Firebase PUT ${path}: ${r.status} ${r.statusText}`);
    return r.json();
}

// ─── Berlin TZ helpers ──────────────────────────────────────────────
function berlinNow() {
    const now = new Date();
    const fmt = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Europe/Berlin',
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', weekday: 'short', hour12: false
    });
    const parts = Object.fromEntries(
        fmt.formatToParts(now).filter(p => p.type !== 'literal').map(p => [p.type, p.value])
    );
    const dayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    return {
        dateKey: `${parts.year}-${parts.month}-${parts.day}`,
        hhmm: `${parts.hour}:${parts.minute}`,
        dayOfWeek: dayMap[parts.weekday]
    };
}
function isTimeReached(configHHMM, currentHHMM) {
    const [ch, cm] = String(configHHMM || '08:30').split(':').map(Number);
    const [hh, mm] = currentHHMM.split(':').map(Number);
    return (hh > ch) || (hh === ch && mm >= cm);
}

// ─── Formatting ─────────────────────────────────────────────────────
function fmtEuro(n) {
    n = Number(n);
    if (!isFinite(n)) return '—';
    if (Math.abs(n) >= 1e9) return '€' + (n / 1e9).toFixed(2) + 'B';
    if (Math.abs(n) >= 1e6) return '€' + (n / 1e6).toFixed(2) + 'M';
    if (Math.abs(n) >= 1e3) return '€' + (n / 1e3).toFixed(1) + 'K';
    return '€' + Math.round(n).toLocaleString();
}
function fmtInt(n) {
    n = Number(n);
    if (!isFinite(n)) return '—';
    return n.toLocaleString();
}
function fmtPct(n, digits = 1) {
    n = Number(n);
    if (!isFinite(n)) return '—';
    return n.toFixed(digits) + '%';
}
function fmtDate(input) {
    if (!input) return 'Unknown';
    const d = typeof input === 'number' ? new Date(input) : new Date(input);
    if (isNaN(d.getTime())) return 'Unknown';
    return d.toLocaleString('en-GB', {
        timeZone: 'Europe/Berlin',
        weekday: 'short', day: '2-digit', month: 'short', year: 'numeric',
        hour: '2-digit', minute: '2-digit'
    }) + ' Berlin';
}
function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}
function truncate(s, n) {
    s = String(s == null ? '' : s);
    return s.length > n ? s.slice(0, n - 1) + '…' : s;
}
function fmtDeltaBadge(delta, pct, prefix = '') {
    // Returns inline HTML for ▲/▼ badge
    if (delta === null || delta === undefined || !isFinite(delta) || delta === 0) {
        return `<span style="color:#94a3b8;font-weight:600;">— flat</span>`;
    }
    const up = delta > 0;
    const arrow = up ? '▲' : '▼';
    const color = up ? '#10b981' : '#ef4444';
    return `<span style="color:${color};font-weight:700;">${arrow} ${prefix}${fmtPct(Math.abs(pct))}</span>`;
}

// ─── QuickChart URL builder ─────────────────────────────────────────
function quickChartUrl(config, opts = {}) {
    const params = new URLSearchParams();
    params.set('c', JSON.stringify(config));
    params.set('w', String(opts.w || 560));
    params.set('h', String(opts.h || 280));
    params.set('bkg', opts.bkg || 'white');
    params.set('devicePixelRatio', '2');
    return `${QC_BASE}?${params.toString()}`;
}

// ─── Data extractors ────────────────────────────────────────────────
function detectUsed(loc) {
    // locationData compressed by saveToFirebase uses s: 1 (Used) / s: 0 (Free) as a number.
    // Uncompressed form (legacy) uses status: 'Used'. Be permissive across both.
    if (loc.s !== undefined) return loc.s === 1 || loc.s === '1' || loc.s === 'Used' || loc.s === true;
    if (loc.status !== undefined) return loc.status === 'Used';
    const q = loc.q !== undefined ? loc.q : loc.qty;
    return q !== undefined && q !== null && Number(q) > 0;
}
function computeZoneBreakdown(locations) {
    const zones = {};
    locations.forEach(l => {
        const zone = l.z || l.zone || 'Unknown';
        if (!zones[zone]) zones[zone] = { used: 0, free: 0, total: 0 };
        if (detectUsed(l)) zones[zone].used++;
        else zones[zone].free++;
        zones[zone].total++;
    });
    return zones;
}
function computeWoWFlags(weeklyHistory, latestFlagSummary) {
    if (!weeklyHistory) return null;
    const weeks = Object.keys(weeklyHistory).sort();
    if (weeks.length < 2) return null;
    const prev = weeklyHistory[weeks[weeks.length - 2]];
    if (!prev || !prev.flags) return null;
    const prevFlags = prev.flags;
    const currFlags = latestFlagSummary;
    const prevValue = Object.values(prevFlags).reduce((s, f) => s + (Number(f.value) || 0), 0);
    const prevQty = Object.values(prevFlags).reduce((s, f) => s + (Number(f.qty) || 0), 0);
    const currValue = Object.values(currFlags).reduce((s, f) => s + (Number(f.value) || 0), 0);
    const currQty = Object.values(currFlags).reduce((s, f) => s + (Number(f.qty) || 0), 0);
    // Per-flag deltas
    const perFlag = {};
    Object.keys(currFlags).forEach(name => {
        const cv = Number(currFlags[name].value) || 0;
        const pv = Number((prevFlags[name] || {}).value) || 0;
        perFlag[name] = { delta: cv - pv, pct: pv > 0 ? ((cv - pv) / pv * 100) : (cv > 0 ? 100 : 0) };
    });
    return {
        totalValue: { delta: currValue - prevValue, pct: prevValue > 0 ? ((currValue - prevValue) / prevValue * 100) : 0 },
        totalQty: { delta: currQty - prevQty, pct: prevQty > 0 ? ((currQty - prevQty) / prevQty * 100) : 0 },
        perFlag,
        prevWeekKey: weeks[weeks.length - 2],
        currWeekKey: weeks[weeks.length - 1]
    };
}

// ─── Aging bucket labels ────────────────────────────────────────────
const WMS_AGE_BUCKETS = [
    { key: 'age_0_30',   label: '0–30 d',    color: '#10b981' },
    { key: 'age_31_60',  label: '31–60 d',   color: '#3b82f6' },
    { key: 'age_61_90',  label: '61–90 d',   color: '#06b6d4' },
    { key: 'age_91_180', label: '91–180 d',  color: '#f59e0b' },
    { key: 'age_181_365',label: '181–365 d', color: '#f97316' },
    { key: 'age_365plus',label: '365+ d',    color: '#ef4444' }
];
// ERP keys match the dashboard's ERP_AGE_BUCKETS in src/index.html
const ERP_AGE_BUCKETS = [
    { key: '0-90',    label: '0–90 d (Fresh)',         color: '#10b981' },
    { key: '91-180',  label: '91–180 d',               color: '#3b82f6' },
    { key: '181-365', label: '181–365 d',              color: '#f59e0b' },
    { key: '366-730', label: '366–730 d (Stale)',      color: '#ef4444' },
    { key: '730+',    label: '730+ d (Write-off)',     color: '#b91c1c' }
];
const MAIN_WAREHOUSE = '14501';

// Decode ERP aging chunk format produced by encodeErpAgingMap in src/index.html.
// Returns a map keyed by `itemNum|warehouse` so we can filter by warehouse suffix.
function decodeErpAgingChunk(enc) {
    if (!enc || !enc.n) return {};
    const toArr = x => Array.isArray(x) ? x : (x && typeof x === 'object') ? Object.keys(x).sort((a,b)=>+a-+b).map(k=>x[k]) : [];
    const keys = toArr(enc.keys), avgDays = toArr(enc.avgDays), totQty = toArr(enc.totQty), totVal = toArr(enc.totVal);
    const bucketKeys = ERP_AGE_BUCKETS.map(b => b.key);
    const bq = {}, bv = {};
    bucketKeys.forEach(bk => { bq[bk] = toArr(enc[bk + '_q']); bv[bk] = toArr(enc[bk + '_v']); });
    const out = {};
    for (let i = 0; i < enc.n; i++) {
        const buckets = {};
        bucketKeys.forEach(bk => { buckets[bk] = { qty: bq[bk][i] || 0, value: bv[bk][i] || 0 }; });
        out[keys[i]] = {
            avgDays: avgDays[i] || 0, totalQty: totQty[i] || 0, totalValue: totVal[i] || 0,
            buckets
        };
    }
    return out;
}

// Aggregate aging buckets, filtered to a specific warehouse suffix (e.g. '14501').
// Pass null/undefined to get global totals across all warehouses.
function aggregateAgingForWarehouse(chunksObj, warehouseFilter) {
    const buckets = {};
    ERP_AGE_BUCKETS.forEach(b => { buckets[b.key] = { value: 0, qty: 0, skuCount: 0 }; });
    let totalValue = 0, totalQty = 0, daysValSum = 0, keyCount = 0;
    if (!chunksObj) return { buckets, totalValue, totalQty, weightedAvgDays: 0, keyCount };
    const chunkArr = Array.isArray(chunksObj) ? chunksObj : Object.values(chunksObj);
    for (const enc of chunkArr) {
        const decoded = decodeErpAgingChunk(enc);
        for (const [k, e] of Object.entries(decoded)) {
            if (warehouseFilter) {
                const wh = k.split('|')[1] || '';
                if (wh !== warehouseFilter) continue;
            }
            totalValue += e.totalValue;
            totalQty += e.totalQty;
            daysValSum += (e.avgDays || 0) * (e.totalValue || 0);
            keyCount++;
            for (const [bk, bv] of Object.entries(e.buckets || {})) {
                if (!buckets[bk]) buckets[bk] = { value: 0, qty: 0, skuCount: 0 };
                buckets[bk].value += bv.value || 0;
                buckets[bk].qty += bv.qty || 0;
                if ((bv.value || 0) > 0) buckets[bk].skuCount++;
            }
        }
    }
    return {
        buckets, totalValue, totalQty, keyCount,
        weightedAvgDays: totalValue > 0 ? Math.round(daysValSum / totalValue) : 0
    };
}

// ─── Common email styling ───────────────────────────────────────────
const CARD_BG = '#0f172a';
const PAGE_BG = '#0b1220';
const TEXT_MAIN = '#f1f5f9';
const TEXT_MUTED = '#94a3b8';
const TEXT_SECONDARY = '#cbd5e1';
const BORDER = 'rgba(148,163,184,0.15)';

function kpiCell(kpi) {
    return `<td valign="top" style="padding:14px 12px;background:${CARD_BG};border-radius:10px;text-align:center;width:33%;">
        <div style="font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.08em;text-transform:uppercase;margin-bottom:6px;">${kpi.label}</div>
        <div style="font-size:21px;color:${kpi.color || TEXT_MAIN};font-weight:800;line-height:1.1;">${kpi.value}</div>
        ${kpi.sub ? `<div style="font-size:11px;color:${TEXT_SECONDARY};margin-top:4px;">${kpi.sub}</div>` : ''}
    </td>`;
}
function kpiGrid(kpis) {
    const rows = [];
    for (let i = 0; i < kpis.length; i += 3) {
        const slice = kpis.slice(i, i + 3);
        const cells = slice.map(kpiCell).join('<td style="width:8px;"></td>');
        // pad to 3 columns
        let pad = '';
        for (let p = slice.length; p < 3; p++) pad += '<td style="width:8px;"></td><td style="width:33%;"></td>';
        rows.push(`<tr>${cells}${pad}</tr>`);
        rows.push(`<tr><td colspan="5" style="height:8px;font-size:0;line-height:0;">&nbsp;</td></tr>`);
    }
    return `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin-bottom:8px;">${rows.join('')}</table>`;
}
function sectionTitle(text) {
    return `<div style="font-size:11px;color:${TEXT_MUTED};font-weight:800;letter-spacing:0.1em;text-transform:uppercase;margin:18px 4px 10px;">${text}</div>`;
}
function chartImage(url, alt) {
    return `<div style="background:#ffffff;border-radius:10px;padding:8px;margin-bottom:6px;text-align:center;">
        <img src="${url}" alt="${alt}" width="560" style="display:block;width:100%;max-width:560px;height:auto;border-radius:6px;">
    </div>`;
}

// ─── Email shell ────────────────────────────────────────────────────
function emailShell({ accent, title, subtitle, lastUpdatedLine, heroBadge, body }) {
    return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:${PAGE_BG};font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:${TEXT_MAIN};">
<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background:${PAGE_BG};padding:24px 12px;">
    <tr><td align="center">
        <table role="presentation" cellpadding="0" cellspacing="0" width="640" style="max-width:640px;background:#111c2f;border-radius:16px;overflow:hidden;border:1px solid ${BORDER};">
            <!-- Header -->
            <tr><td style="padding:24px 28px;background:linear-gradient(135deg,${accent}22,${accent}05);border-bottom:1px solid ${BORDER};">
                <table role="presentation" cellpadding="0" cellspacing="0" width="100%">
                    <tr>
                        <td>
                            <div style="font-size:21px;font-weight:800;color:${TEXT_MAIN};letter-spacing:-0.01em;">${title}</div>
                            ${subtitle ? `<div style="font-size:13px;color:${TEXT_SECONDARY};margin-top:4px;">${subtitle}</div>` : ''}
                            <div style="font-size:12px;color:${accent};font-weight:700;margin-top:10px;">⏱ ${lastUpdatedLine}</div>
                        </td>
                        ${heroBadge ? `<td align="right" valign="top" style="white-space:nowrap;">${heroBadge}</td>` : ''}
                    </tr>
                </table>
            </td></tr>

            <!-- Body -->
            <tr><td style="padding:18px 24px 8px;">${body}</td></tr>

            <!-- CTA -->
            <tr><td style="padding:8px 24px 26px;text-align:center;">
                <a href="${DASHBOARD_URL}" style="display:inline-block;padding:13px 32px;background:${accent};color:#0b1220;text-decoration:none;font-weight:800;border-radius:10px;font-size:14px;letter-spacing:0.01em;">Open Full Dashboard →</a>
            </td></tr>

            <!-- Footer -->
            <tr><td style="padding:14px 24px 22px;background:${PAGE_BG};border-top:1px solid ${BORDER};">
                <div style="font-size:11px;color:#64748b;text-align:center;line-height:1.6;">
                    Automated daily digest from <a href="${DASHBOARD_URL}" style="color:#93c5fd;text-decoration:none;">Warehouse Intelligence</a>.<br>
                    To stop receiving this email, ask the dashboard admin to remove your address from settings ⚙️.
                </div>
            </td></tr>
        </table>
    </td></tr>
</table>
</body></html>`;
}

// ─── WAREHOUSE PAYLOAD ──────────────────────────────────────────────
async function buildWarehousePayload() {
    const data = await fbGet('warehouseData');
    if (!data) return null;
    const flagSummary = data.flagSummary || {};
    const agingSummary = data.agingSummary || {};
    const locations = data.locations || [];
    const highAgeItems = data.highAgeItems || [];
    const total = locations.length;
    let used = 0;
    locations.forEach(l => { if (detectUsed(l)) used++; });
    const free = Math.max(total - used, 0);
    const utilization = total > 0 ? (used / total * 100) : 0;
    const totalValue = Object.values(flagSummary).reduce((s, f) => s + (Number(f.value) || 0), 0);
    const totalQty = Object.values(flagSummary).reduce((s, f) => s + (Number(f.qty) || 0), 0);
    const lastUpdated = data.updated || null;

    // Zone breakdown
    const zones = computeZoneBreakdown(locations);
    const zoneList = Object.entries(zones)
        .sort((a, b) => b[1].total - a[1].total)
        .slice(0, 8); // top 8 zones

    // Class breakdown (from compressed locations: c = class)
    const classBreakdown = {};
    locations.forEach(l => {
        const c = l.c || l.class || 'Unknown';
        if (!classBreakdown[c]) classBreakdown[c] = { total: 0, used: 0, qty: 0, value: 0 };
        classBreakdown[c].total++;
        if (detectUsed(l)) classBreakdown[c].used++;
        classBreakdown[c].qty += Number(l.q !== undefined ? l.q : (l.qty || 0));
        classBreakdown[c].value += Number(l.v !== undefined ? l.v : (l.value || 0));
    });
    const classList = Object.entries(classBreakdown)
        .sort((a, b) => b[1].value - a[1].value)
        .slice(0, 8);

    // Group breakdown (top 10 by location count)
    const groupBreakdown = {};
    locations.forEach(l => {
        const g = l.g || l.group || 'Unknown';
        if (!groupBreakdown[g]) groupBreakdown[g] = { total: 0, used: 0, qty: 0, value: 0 };
        groupBreakdown[g].total++;
        if (detectUsed(l)) groupBreakdown[g].used++;
        groupBreakdown[g].qty += Number(l.q !== undefined ? l.q : (l.qty || 0));
        groupBreakdown[g].value += Number(l.v !== undefined ? l.v : (l.value || 0));
    });
    const groupList = Object.entries(groupBreakdown)
        .sort((a, b) => b[1].value - a[1].value)
        .slice(0, 10);

    // Aging
    const bracketsObj = agingSummary.brackets || {};
    const valuesObj = agingSummary.values || {};
    const avgAge = agingSummary.avgAge || 0;
    const agingRows = WMS_AGE_BUCKETS.map(b => ({
        label: b.label,
        color: b.color,
        skus: Number(bracketsObj[b.key]) || 0,
        value: Number(valuesObj[b.key]) || 0
    }));
    const agingTotalValue = agingRows.reduce((s, r) => s + r.value, 0);

    // Week-over-week
    let wow = null;
    try {
        const weeklyHistory = await fbGet('weeklyFlagHistory');
        wow = computeWoWFlags(weeklyHistory, flagSummary);
    } catch (e) { /* WoW is optional */ }

    // Top flags
    const topFlags = Object.entries(flagSummary)
        .filter(([, v]) => v && (v.value || 0) > 0)
        .sort((a, b) => (b[1].value || 0) - (a[1].value || 0))
        .slice(0, 7);

    // ─── Charts ─────────────────────────────────────────────────────
    const spaceChartUrl = quickChartUrl({
        type: 'doughnut',
        data: {
            labels: ['Used', 'Free'],
            datasets: [{ data: [used, free], backgroundColor: ['#ef4444', '#10b981'], borderWidth: 0 }]
        },
        options: {
            cutout: '60%',
            plugins: {
                title: { display: true, text: `Space Distribution — ${utilization.toFixed(1)}% utilized`, font: { size: 14, weight: 'bold' }, color: '#0f172a' },
                legend: { position: 'bottom', labels: { color: '#334155', font: { size: 12, weight: 'bold' } } },
                datalabels: { color: '#ffffff', font: { weight: 'bold', size: 13 } }
            }
        }
    }, { w: 560, h: 260 });

    const zoneChartUrl = quickChartUrl({
        type: 'bar',
        data: {
            labels: zoneList.map(([z]) => z),
            datasets: [
                { label: 'Used', data: zoneList.map(([, v]) => v.used), backgroundColor: '#ef4444', stack: 's' },
                { label: 'Free', data: zoneList.map(([, v]) => v.free), backgroundColor: '#10b981', stack: 's' }
            ]
        },
        options: {
            plugins: {
                title: { display: true, text: 'Zone Capacity (locations)', font: { size: 14, weight: 'bold' }, color: '#0f172a' },
                legend: { position: 'bottom', labels: { color: '#334155', font: { size: 12 } } }
            },
            scales: {
                x: { stacked: true, ticks: { color: '#475569' }, grid: { display: false } },
                y: { stacked: true, ticks: { color: '#475569' }, grid: { color: '#e2e8f0' } }
            }
        }
    }, { w: 560, h: 280 });

    const agingChartUrl = quickChartUrl({
        type: 'bar',
        data: {
            labels: agingRows.map(r => r.label),
            datasets: [{
                label: 'Value (€)',
                data: agingRows.map(r => Math.round(r.value)),
                backgroundColor: agingRows.map(r => r.color),
                borderWidth: 0
            }]
        },
        options: {
            plugins: {
                title: { display: true, text: `Inventory by Age (€) — avg ${avgAge} days`, font: { size: 14, weight: 'bold' }, color: '#0f172a' },
                legend: { display: false }
            },
            scales: {
                x: { ticks: { color: '#475569' }, grid: { display: false } },
                y: { ticks: { color: '#475569' }, grid: { color: '#e2e8f0' } }
            }
        }
    }, { w: 560, h: 250 });

    // ─── Subject ────────────────────────────────────────────────────
    const deltaText = wow ? `${wow.totalValue.delta >= 0 ? '▲' : '▼'} ${Math.abs(wow.totalValue.pct).toFixed(1)}% WoW` : '';
    const subject = `📦 Warehouse Daily — ${fmtEuro(totalValue)} stock · ${utilization.toFixed(1)}% utilized ${deltaText ? '· ' + deltaText : ''}`;

    // ─── Hero badge (Utilization) ──────────────────────────────────
    const heroBadge = `<div style="display:inline-block;padding:8px 16px;background:#0f172a;border:1px solid ${BORDER};border-radius:10px;text-align:center;">
        <div style="font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.08em;text-transform:uppercase;">Utilization</div>
        <div style="font-size:24px;color:${utilization >= 80 ? '#ef4444' : utilization >= 60 ? '#fbbf24' : '#10b981'};font-weight:800;line-height:1.1;margin-top:2px;">${utilization.toFixed(1)}%</div>
    </div>`;

    // ─── Body sections ──────────────────────────────────────────────
    const kpiSection = kpiGrid([
        { label: 'Total Locations', value: fmtInt(total), color: TEXT_MAIN },
        { label: 'Used', value: fmtInt(used), color: '#ef4444', sub: utilization.toFixed(1) + '%' },
        { label: 'Free', value: fmtInt(free), color: '#10b981' },
        { label: 'Stock Qty', value: fmtInt(totalQty), color: TEXT_MAIN, sub: wow ? fmtDeltaBadge(wow.totalQty.delta, wow.totalQty.pct) : '' },
        { label: 'Stock Value', value: fmtEuro(totalValue), color: '#fbbf24', sub: wow ? fmtDeltaBadge(wow.totalValue.delta, wow.totalValue.pct) : '' },
        { label: 'Avg Age', value: avgAge + 'd', color: avgAge >= 180 ? '#ef4444' : avgAge >= 90 ? '#fbbf24' : '#10b981' },
        { label: 'Active Flags', value: fmtInt(Object.keys(flagSummary).length), color: '#93c5fd' },
        { label: 'Active Zones', value: fmtInt(Object.keys(zones).length), color: '#c084fc' },
        { label: 'WoW Trend', value: wow ? (wow.totalValue.delta >= 0 ? '▲' : '▼') + ' ' + fmtPct(Math.abs(wow.totalValue.pct)) : 'n/a', color: wow ? (wow.totalValue.delta >= 0 ? '#10b981' : '#ef4444') : TEXT_MUTED, sub: wow ? `vs ${wow.prevWeekKey}` : '' }
    ]);

    const spaceSection = sectionTitle('Space distribution') + chartImage(spaceChartUrl, 'Space distribution donut');
    const zoneSection = zoneList.length > 0 ? (sectionTitle('Zone capacity') + chartImage(zoneChartUrl, 'Zone capacity bar')) : '';

    // Aging table
    const agingTable = `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background:${CARD_BG};border-radius:10px;overflow:hidden;">
        <tr style="background:rgba(148,163,184,0.08);">
            <th align="left"  style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">Age bucket</th>
            <th align="right" style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">Unique SKUs</th>
            <th align="right" style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">Value</th>
            <th align="right" style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">% of total</th>
        </tr>
        ${agingRows.map(r => `<tr style="border-top:1px solid ${BORDER};">
            <td style="padding:9px 12px;font-size:13px;color:${TEXT_MAIN};font-weight:600;">
                <span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${r.color};margin-right:8px;vertical-align:middle;"></span>${r.label}
            </td>
            <td align="right" style="padding:9px 12px;font-size:13px;color:${TEXT_SECONDARY};">${fmtInt(r.skus)}</td>
            <td align="right" style="padding:9px 12px;font-size:13px;color:#fbbf24;font-weight:700;">${fmtEuro(r.value)}</td>
            <td align="right" style="padding:9px 12px;font-size:13px;color:${TEXT_SECONDARY};">${agingTotalValue > 0 ? fmtPct(r.value / agingTotalValue * 100) : '—'}</td>
        </tr>`).join('')}
    </table>`;
    const agingSection = sectionTitle('Inventory aging') + chartImage(agingChartUrl, 'Aging buckets bar') + agingTable;

    // Top flags table
    const topFlagsRows = topFlags.map(([name, v]) => {
        const wowDelta = wow && wow.perFlag[name] ? wow.perFlag[name] : null;
        return `<tr style="border-top:1px solid ${BORDER};">
            <td style="padding:9px 12px;font-size:13px;color:${TEXT_MAIN};font-weight:600;">${name}</td>
            <td align="right" style="padding:9px 12px;font-size:13px;color:${TEXT_SECONDARY};">${fmtInt(v.locations || 0)} locs</td>
            <td align="right" style="padding:9px 12px;font-size:13px;color:${TEXT_SECONDARY};">${fmtInt(v.qty || 0)}</td>
            <td align="right" style="padding:9px 12px;font-size:13px;color:#fbbf24;font-weight:700;">${fmtEuro(v.value || 0)}</td>
            <td align="right" style="padding:9px 12px;font-size:12px;">${wowDelta ? fmtDeltaBadge(wowDelta.delta, wowDelta.pct) : '—'}</td>
        </tr>`;
    }).join('');
    const topFlagsTable = `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background:${CARD_BG};border-radius:10px;overflow:hidden;">
        <tr style="background:rgba(148,163,184,0.08);">
            <th align="left"  style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">Flag</th>
            <th align="right" style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">Locations</th>
            <th align="right" style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">Items</th>
            <th align="right" style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">Value</th>
            <th align="right" style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">WoW</th>
        </tr>${topFlagsRows}
    </table>`;
    const flagsSection = sectionTitle('Top inventory flags by value') + topFlagsTable;

    // Zone table
    const zonesTableRows = zoneList.map(([name, v]) => {
        const util = v.total > 0 ? (v.used / v.total * 100) : 0;
        return `<tr style="border-top:1px solid ${BORDER};">
            <td style="padding:9px 12px;font-size:13px;color:${TEXT_MAIN};font-weight:600;">${name}</td>
            <td align="right" style="padding:9px 12px;font-size:13px;color:${TEXT_SECONDARY};">${fmtInt(v.total)}</td>
            <td align="right" style="padding:9px 12px;font-size:13px;color:#ef4444;">${fmtInt(v.used)}</td>
            <td align="right" style="padding:9px 12px;font-size:13px;color:#10b981;">${fmtInt(v.free)}</td>
            <td align="right" style="padding:9px 12px;font-size:13px;font-weight:700;color:${util >= 80 ? '#ef4444' : util >= 60 ? '#fbbf24' : '#10b981'};">${fmtPct(util)}</td>
        </tr>`;
    }).join('');
    const zonesTable = zoneList.length > 0 ? `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background:${CARD_BG};border-radius:10px;overflow:hidden;">
        <tr style="background:rgba(148,163,184,0.08);">
            <th align="left"  style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">Zone</th>
            <th align="right" style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">Total</th>
            <th align="right" style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">Used</th>
            <th align="right" style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">Free</th>
            <th align="right" style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">Utilization</th>
        </tr>${zonesTableRows}
    </table>` : '';
    const zonesSection = zonesTable ? sectionTitle('Zone breakdown') + zonesTable : '';

    // Class breakdown (Jewellery / Non-Jewellery / etc.)
    const classRows = classList.map(([name, v]) => {
        const util = v.total > 0 ? (v.used / v.total * 100) : 0;
        return `<tr style="border-top:1px solid ${BORDER};">
            <td style="padding:9px 12px;font-size:13px;color:${TEXT_MAIN};font-weight:600;">${name}</td>
            <td align="right" style="padding:9px 12px;font-size:13px;color:${TEXT_SECONDARY};">${fmtInt(v.total)}</td>
            <td align="right" style="padding:9px 12px;font-size:13px;color:#ef4444;">${fmtInt(v.used)}</td>
            <td align="right" style="padding:9px 12px;font-size:13px;color:${TEXT_SECONDARY};">${fmtInt(v.qty)}</td>
            <td align="right" style="padding:9px 12px;font-size:13px;color:#fbbf24;font-weight:700;">${fmtEuro(v.value)}</td>
            <td align="right" style="padding:9px 12px;font-size:13px;font-weight:700;color:${util >= 80 ? '#ef4444' : util >= 60 ? '#fbbf24' : '#10b981'};">${fmtPct(util)}</td>
        </tr>`;
    }).join('');
    const classTable = classList.length > 0 ? `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background:${CARD_BG};border-radius:10px;overflow:hidden;">
        <tr style="background:rgba(148,163,184,0.08);">
            <th align="left"  style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">Class</th>
            <th align="right" style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">Locs</th>
            <th align="right" style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">Used</th>
            <th align="right" style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">Qty</th>
            <th align="right" style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">Value</th>
            <th align="right" style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">Util</th>
        </tr>${classRows}
    </table>` : '';
    const classSection = classTable ? sectionTitle('Class breakdown') + classTable : '';

    // Group breakdown (top 10)
    const groupRows = groupList.map(([name, v]) => {
        const util = v.total > 0 ? (v.used / v.total * 100) : 0;
        return `<tr style="border-top:1px solid ${BORDER};">
            <td style="padding:9px 12px;font-size:13px;color:${TEXT_MAIN};font-weight:600;">${name}</td>
            <td align="right" style="padding:9px 12px;font-size:13px;color:${TEXT_SECONDARY};">${fmtInt(v.total)}</td>
            <td align="right" style="padding:9px 12px;font-size:13px;color:#ef4444;">${fmtInt(v.used)}</td>
            <td align="right" style="padding:9px 12px;font-size:13px;color:${TEXT_SECONDARY};">${fmtInt(v.qty)}</td>
            <td align="right" style="padding:9px 12px;font-size:13px;color:#fbbf24;font-weight:700;">${fmtEuro(v.value)}</td>
            <td align="right" style="padding:9px 12px;font-size:13px;font-weight:700;color:${util >= 80 ? '#ef4444' : util >= 60 ? '#fbbf24' : '#10b981'};">${fmtPct(util)}</td>
        </tr>`;
    }).join('');
    const groupTable = groupList.length > 0 ? `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background:${CARD_BG};border-radius:10px;overflow:hidden;">
        <tr style="background:rgba(148,163,184,0.08);">
            <th align="left"  style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">Group</th>
            <th align="right" style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">Locs</th>
            <th align="right" style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">Used</th>
            <th align="right" style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">Qty</th>
            <th align="right" style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">Value</th>
            <th align="right" style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">Util</th>
        </tr>${groupRows}
    </table>` : '';
    const groupSection = groupTable ? sectionTitle('Top groups (by stock value)') + groupTable : '';

    // Top 10 high-age items (from pre-computed Firebase highAgeItems)
    const topAgeItems = (Array.isArray(highAgeItems) ? highAgeItems : [])
        .map(d => ({
            sku: d.sk || '',
            name: d.pn || '',
            vendor: d.vn || '',
            location: d.l || '',
            cls: d.c || '',
            flag: d.f || '',
            age: Number(d.a) || 0,
            qty: Number(d.q) || 0,
            value: Number(d.v) || 0
        }))
        .sort((a, b) => (b.age * b.qty) - (a.age * a.qty))
        .slice(0, 10);
    const ageItemsRows = topAgeItems.map(it => {
        const ageColor = it.age >= 365 ? '#ef4444' : it.age >= 180 ? '#fbbf24' : '#06b6d4';
        return `<tr style="border-top:1px solid ${BORDER};">
            <td style="padding:8px 10px;font-size:12px;color:${TEXT_MAIN};font-weight:600;font-family:'SF Mono',Monaco,Menlo,monospace;">${it.sku || '—'}</td>
            <td style="padding:8px 10px;font-size:12px;color:${TEXT_SECONDARY};max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escapeHtml(it.name)}">${escapeHtml(truncate(it.name, 28)) || '—'}</td>
            <td style="padding:8px 10px;font-size:12px;color:${TEXT_SECONDARY};">${escapeHtml(it.location)}</td>
            <td align="right" style="padding:8px 10px;font-size:12px;color:${ageColor};font-weight:700;">${it.age}d</td>
            <td align="right" style="padding:8px 10px;font-size:12px;color:${TEXT_SECONDARY};">${fmtInt(it.qty)}</td>
            <td align="right" style="padding:8px 10px;font-size:12px;color:#fbbf24;font-weight:700;">${fmtEuro(it.value)}</td>
        </tr>`;
    }).join('');
    const ageItemsTable = topAgeItems.length > 0 ? `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background:${CARD_BG};border-radius:10px;overflow:hidden;">
        <tr style="background:rgba(148,163,184,0.08);">
            <th align="left"  style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">SKU</th>
            <th align="left"  style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">Item</th>
            <th align="left"  style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">Location</th>
            <th align="right" style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">Age</th>
            <th align="right" style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">Qty</th>
            <th align="right" style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">Value</th>
        </tr>${ageItemsRows}
    </table>` : '';
    const ageItemsSection = ageItemsTable ? sectionTitle('Top 10 high-age items (Action Required)') + ageItemsTable : '';

    const body = kpiSection + spaceSection + zoneSection + agingSection + ageItemsSection + flagsSection + zonesSection + classSection + groupSection;

    const html = emailShell({
        accent: '#3b82f6',
        title: '📦 Warehouse Dashboard — Daily Digest',
        subtitle: 'Space utilization, aging, flags, and week-over-week trends.',
        lastUpdatedLine: `Last updated ${fmtDate(lastUpdated)}`,
        heroBadge,
        body
    });
    return { subject, html, lastUpdated };
}

// ─── ERP PAYLOAD ────────────────────────────────────────────────────
// Focused on Main Warehouse (14501) with a secondary roll-up of all other warehouses.
async function buildErpPayload() {
    const data = await fbGet('erpData/current');
    if (!data) return null;
    const summary = data.summary || {};
    const totals = summary.totals || {};
    const stores = summary.stores || {}; // { wh: { qty, value, avblQty, avblVal, skuCount } }
    const storeJpNjp = summary.storeJpNjp || {}; // { wh: { jp:{value,qty}, njp:{value,qty} } }
    const storeCategoryCross = summary.storeCategoryCross || {}; // { wh: { buyingCat: value } }  — value-only
    const storeMaterialCross = summary.storeMaterialCross || {}; // { wh: { material: { value, qty } } }
    const storeConfigCross = summary.storeConfigCross || {};   // { wh: { config: { value, qty } } }
    const buyingCategories = summary.buyingCategories || {}; // global
    const categories = summary.categories || {};             // global accounted-under
    const vendors = summary.vendors || {};                   // global
    const lastUpdated = data.updated || null;

    const grandValue = Number(totals.value) || 0;
    const grandQty = Number(totals.qty) || 0;
    const grandSkus = Number(totals.skus) || 0;
    const totalStores = Number(totals.stores) || Object.keys(stores).length;

    // ─── Main warehouse 14501 extracts ───────────────────────────────
    const mw = stores[MAIN_WAREHOUSE] || { qty: 0, value: 0, avblQty: 0, avblVal: 0, skuCount: 0 };
    const mwValue = Number(mw.value) || 0;
    const mwQty = Number(mw.qty) || 0;
    const mwSkuCount = Number(mw.skuCount) || 0;
    const mwAvblQty = Number(mw.avblQty) || 0;
    const mwAvblVal = Number(mw.avblVal) || 0;
    const mwShare = grandValue > 0 ? (mwValue / grandValue * 100) : 0;

    const mwJp = (storeJpNjp[MAIN_WAREHOUSE] && storeJpNjp[MAIN_WAREHOUSE].jp) || { value: 0, qty: 0 };
    const mwNjp = (storeJpNjp[MAIN_WAREHOUSE] && storeJpNjp[MAIN_WAREHOUSE].njp) || { value: 0, qty: 0 };
    const mwJpValue = Number(mwJp.value) || 0;
    const mwNjpValue = Number(mwNjp.value) || 0;
    const mwJpQty = Number(mwJp.qty) || 0;
    const mwNjpQty = Number(mwNjp.qty) || 0;
    const mwJpPct = mwValue > 0 ? (mwJpValue / mwValue * 100) : 0;
    const mwNjpPct = mwValue > 0 ? (mwNjpValue / mwValue * 100) : 0;

    // 14501 buying categories (value-only cross — derive sorted top list)
    const mwBuyingRaw = storeCategoryCross[MAIN_WAREHOUSE] || {};
    const mwBuying = Object.entries(mwBuyingRaw)
        .map(([name, value]) => ({ name, value: Number(value) || 0 }))
        .filter(x => x.value > 0)
        .sort((a, b) => b.value - a.value)
        .slice(0, 8);

    // 14501 materials
    const mwMaterialsRaw = storeMaterialCross[MAIN_WAREHOUSE] || {};
    const mwMaterials = Object.entries(mwMaterialsRaw)
        .map(([name, v]) => ({ name, value: Number(v && v.value) || 0, qty: Number(v && v.qty) || 0 }))
        .filter(x => x.value > 0)
        .sort((a, b) => b.value - a.value)
        .slice(0, 8);

    // 14501 configs
    const mwConfigsRaw = storeConfigCross[MAIN_WAREHOUSE] || {};
    const mwConfigs = Object.entries(mwConfigsRaw)
        .map(([name, v]) => ({ name, value: Number(v && v.value) || 0, qty: Number(v && v.qty) || 0 }))
        .filter(x => x.value > 0)
        .sort((a, b) => b.value - a.value)
        .slice(0, 8);

    // ─── Aging — read chunks once, aggregate twice (14501 + global) ───
    let mwAging = null, globalAging = null;
    try {
        const agingTree = await fbGet('erpData/aging');
        if (agingTree && agingTree.chunks) {
            mwAging = aggregateAgingForWarehouse(agingTree.chunks, MAIN_WAREHOUSE);
            globalAging = aggregateAgingForWarehouse(agingTree.chunks, null);
        }
    } catch (e) { /* aging optional */ }

    // 14501 risk metrics from per-warehouse aging
    const mwWriteoffValue = mwAging && mwAging.buckets['730+'] ? mwAging.buckets['730+'].value : 0;
    const mwStaleValue = mwAging
        ? ((mwAging.buckets['366-730'] && mwAging.buckets['366-730'].value) || 0)
          + ((mwAging.buckets['181-365'] && mwAging.buckets['181-365'].value) || 0)
        : 0;
    const mwFreshValue = mwAging && mwAging.buckets['0-90'] ? mwAging.buckets['0-90'].value : 0;
    const mwDeadSkus = mwAging && mwAging.buckets['730+'] ? mwAging.buckets['730+'].skuCount : 0;
    const mwAvgAge = mwAging ? mwAging.weightedAvgDays : 0;

    // ─── Other warehouses (top by value) ─────────────────────────────
    const otherStores = Object.entries(stores)
        .filter(([wh]) => String(wh) !== MAIN_WAREHOUSE)
        .map(([wh, v]) => ({
            wh,
            qty: Number(v.qty) || 0,
            value: Number(v.value) || 0,
            skuCount: Number(v.skuCount) || 0
        }))
        .sort((a, b) => b.value - a.value)
        .slice(0, 10);

    // ─── Charts ──────────────────────────────────────────────────────
    // 14501 JP/NJP donut
    const mwJpNjpChartUrl = quickChartUrl({
        type: 'doughnut',
        data: {
            labels: ['JP (Jewellery)', 'NJP (Non-Jewellery)'],
            datasets: [{ data: [Math.round(mwJpValue), Math.round(mwNjpValue)], backgroundColor: ['#fbbf24', '#3b82f6'], borderWidth: 0 }]
        },
        options: {
            cutout: '55%',
            plugins: {
                title: { display: true, text: `Main Warehouse 14501 — JP vs NJP value`, font: { size: 14, weight: 'bold' }, color: '#0f172a' },
                legend: { position: 'bottom', labels: { color: '#334155', font: { size: 12, weight: 'bold' } } }
            }
        }
    }, { w: 560, h: 260 });

    // 14501 aging chart
    let mwAgingChartUrl = null;
    if (mwAging && mwAging.totalValue > 0) {
        mwAgingChartUrl = quickChartUrl({
            type: 'bar',
            data: {
                labels: ERP_AGE_BUCKETS.map(b => b.label),
                datasets: [{
                    label: 'Value (€)',
                    data: ERP_AGE_BUCKETS.map(b => Math.round((mwAging.buckets[b.key] && mwAging.buckets[b.key].value) || 0)),
                    backgroundColor: ERP_AGE_BUCKETS.map(b => b.color)
                }]
            },
            options: {
                plugins: {
                    title: { display: true, text: `Main Warehouse 14501 — Aging by value (avg ${mwAvgAge}d)`, font: { size: 14, weight: 'bold' }, color: '#0f172a' },
                    legend: { display: false }
                },
                scales: {
                    x: { ticks: { color: '#475569', font: { size: 9 } }, grid: { display: false } },
                    y: { ticks: { color: '#475569' }, grid: { color: '#e2e8f0' } }
                }
            }
        }, { w: 560, h: 270 });
    }

    // 14501 buying categories chart
    let mwBuyingChartUrl = null;
    if (mwBuying.length > 0) {
        mwBuyingChartUrl = quickChartUrl({
            type: 'bar',
            data: {
                labels: mwBuying.map(c => truncate(c.name, 22)),
                datasets: [{ label: 'Value (€)', data: mwBuying.map(c => Math.round(c.value)), backgroundColor: '#3b82f6' }]
            },
            options: {
                indexAxis: 'y',
                plugins: {
                    title: { display: true, text: `Main Warehouse 14501 — Top buying categories`, font: { size: 14, weight: 'bold' }, color: '#0f172a' },
                    legend: { display: false }
                },
                scales: {
                    x: { ticks: { color: '#475569' }, grid: { color: '#e2e8f0' } },
                    y: { ticks: { color: '#475569' }, grid: { display: false } }
                }
            }
        }, { w: 560, h: 280 });
    }

    // Other warehouses chart
    let otherStoresChartUrl = null;
    if (otherStores.length > 0) {
        otherStoresChartUrl = quickChartUrl({
            type: 'bar',
            data: {
                labels: otherStores.map(s => String(s.wh)),
                datasets: [{ label: 'Value (€)', data: otherStores.map(s => Math.round(s.value)), backgroundColor: '#f59e0b' }]
            },
            options: {
                indexAxis: 'y',
                plugins: {
                    title: { display: true, text: 'Other warehouses by value', font: { size: 14, weight: 'bold' }, color: '#0f172a' },
                    legend: { display: false }
                },
                scales: {
                    x: { ticks: { color: '#475569' }, grid: { color: '#e2e8f0' } },
                    y: { ticks: { color: '#475569' }, grid: { display: false } }
                }
            }
        }, { w: 560, h: 280 });
    }

    // ─── Subject ────────────────────────────────────────────────────
    const subject = `🏪 ERP Daily — Main Warehouse 14501: ${fmtEuro(mwValue)} · ${fmtInt(mwSkuCount)} SKUs (${fmtPct(mwShare)} of all stores)`;

    // ─── Hero badge: 14501 value ────────────────────────────────────
    const heroBadge = `<div style="display:inline-block;padding:8px 16px;background:#0f172a;border:1px solid ${BORDER};border-radius:10px;text-align:center;">
        <div style="font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.08em;text-transform:uppercase;">Main WH 14501</div>
        <div style="font-size:24px;color:#fbbf24;font-weight:800;line-height:1.1;margin-top:2px;">${fmtEuro(mwValue)}</div>
        <div style="font-size:10px;color:${TEXT_SECONDARY};margin-top:3px;">${fmtPct(mwShare)} of total</div>
    </div>`;

    // ─── 14501 KPI grid ─────────────────────────────────────────────
    const mwKpis = [
        { label: '14501 Value', value: fmtEuro(mwValue), color: '#fbbf24', sub: fmtPct(mwShare) + ' of all' },
        { label: '14501 Qty', value: fmtInt(mwQty), color: TEXT_MAIN },
        { label: '14501 SKUs', value: fmtInt(mwSkuCount), color: '#93c5fd' },
        { label: '14501 JP Value', value: fmtEuro(mwJpValue), color: '#fbbf24', sub: fmtPct(mwJpPct) },
        { label: '14501 NJP Value', value: fmtEuro(mwNjpValue), color: '#93c5fd', sub: fmtPct(mwNjpPct) },
        { label: '14501 Avg Age', value: mwAvgAge ? mwAvgAge + 'd' : '—', color: mwAvgAge >= 365 ? '#ef4444' : mwAvgAge >= 180 ? '#fbbf24' : '#10b981' }
    ];
    if (mwAging) {
        mwKpis.push(
            { label: '14501 Write-off', value: fmtEuro(mwWriteoffValue), color: '#ef4444', sub: 'Dead 730+d (' + fmtInt(mwDeadSkus) + ' SKUs)' },
            { label: '14501 Stale', value: fmtEuro(mwStaleValue), color: '#f97316', sub: '181+ days' },
            { label: '14501 Fresh', value: fmtEuro(mwFreshValue), color: '#10b981', sub: '0–90 days' }
        );
    }
    const mwKpiSection = kpiGrid(mwKpis);

    // ─── Sections ───────────────────────────────────────────────────
    // Banner: explicitly state the focus
    const focusBanner = `<div style="background:rgba(245,158,11,0.10);border:1px solid rgba(245,158,11,0.35);border-radius:10px;padding:12px 16px;margin-bottom:14px;">
        <div style="font-size:13px;color:#fbbf24;font-weight:800;">🏠 Main Warehouse 14501 detail · all other warehouses summarised at the bottom</div>
        <div style="font-size:11px;color:${TEXT_SECONDARY};margin-top:3px;">Inventory: ${fmtEuro(mwValue)} (${fmtPct(mwShare)} of €${fmtEuro(grandValue).replace('€','')}) · ${fmtInt(mwQty)} units · ${fmtInt(mwSkuCount)} unique SKUs across ${fmtInt(totalStores)} total stores</div>
    </div>`;

    const mwJpNjpSection = sectionTitle('14501 — Jewellery vs Non-Jewellery') + chartImage(mwJpNjpChartUrl, '14501 JP/NJP donut');
    const mwAgingSection = mwAgingChartUrl
        ? sectionTitle('14501 — Inventory aging by value') + chartImage(mwAgingChartUrl, '14501 aging buckets')
        : '';

    // 14501 aging table
    const mwAgingTable = mwAging && mwAging.totalValue > 0 ? `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background:${CARD_BG};border-radius:10px;overflow:hidden;">
        <tr style="background:rgba(148,163,184,0.08);">
            <th align="left"  style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">Age bucket</th>
            <th align="right" style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">SKUs</th>
            <th align="right" style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">Qty</th>
            <th align="right" style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">Value</th>
            <th align="right" style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">% of WH</th>
        </tr>
        ${ERP_AGE_BUCKETS.map(b => {
            const x = (mwAging.buckets[b.key]) || { value: 0, qty: 0, skuCount: 0 };
            const pct = mwAging.totalValue > 0 ? (x.value / mwAging.totalValue * 100) : 0;
            return `<tr style="border-top:1px solid ${BORDER};">
                <td style="padding:9px 12px;font-size:13px;color:${TEXT_MAIN};font-weight:600;"><span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${b.color};margin-right:8px;vertical-align:middle;"></span>${b.label}</td>
                <td align="right" style="padding:9px 12px;font-size:13px;color:${TEXT_SECONDARY};">${fmtInt(x.skuCount)}</td>
                <td align="right" style="padding:9px 12px;font-size:13px;color:${TEXT_SECONDARY};">${fmtInt(x.qty)}</td>
                <td align="right" style="padding:9px 12px;font-size:13px;color:#fbbf24;font-weight:700;">${fmtEuro(x.value)}</td>
                <td align="right" style="padding:9px 12px;font-size:13px;color:${TEXT_SECONDARY};">${fmtPct(pct)}</td>
            </tr>`;
        }).join('')}
    </table>` : '';
    const mwAgingTableSection = mwAgingTable ? sectionTitle('14501 — Aging detail (numeric)') + mwAgingTable : '';

    // 14501 buying cats
    const mwBuyingChartSection = mwBuyingChartUrl
        ? sectionTitle('14501 — Top buying categories') + chartImage(mwBuyingChartUrl, '14501 buying cats')
        : '';
    const mwBuyingTable = mwBuying.length > 0 ? `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background:${CARD_BG};border-radius:10px;overflow:hidden;">
        <tr style="background:rgba(148,163,184,0.08);">
            <th align="left"  style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">Buying category</th>
            <th align="right" style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">Value</th>
            <th align="right" style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">% of 14501</th>
        </tr>
        ${mwBuying.map(c => `<tr style="border-top:1px solid ${BORDER};">
            <td style="padding:9px 12px;font-size:13px;color:${TEXT_MAIN};font-weight:600;">${escapeHtml(c.name)}</td>
            <td align="right" style="padding:9px 12px;font-size:13px;color:#fbbf24;font-weight:700;">${fmtEuro(c.value)}</td>
            <td align="right" style="padding:9px 12px;font-size:13px;color:${TEXT_SECONDARY};">${mwValue > 0 ? fmtPct(c.value / mwValue * 100) : '—'}</td>
        </tr>`).join('')}
    </table>` : '';
    const mwBuyingTableSection = mwBuyingTable ? sectionTitle('14501 — Buying categories detail') + mwBuyingTable : '';

    // 14501 materials
    const mwMaterialsTable = mwMaterials.length > 0 ? `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background:${CARD_BG};border-radius:10px;overflow:hidden;">
        <tr style="background:rgba(148,163,184,0.08);">
            <th align="left"  style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">Material</th>
            <th align="right" style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">Qty</th>
            <th align="right" style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">Value</th>
            <th align="right" style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">% of 14501</th>
        </tr>
        ${mwMaterials.map(m => `<tr style="border-top:1px solid ${BORDER};">
            <td style="padding:9px 12px;font-size:13px;color:${TEXT_MAIN};font-weight:600;">${escapeHtml(m.name)}</td>
            <td align="right" style="padding:9px 12px;font-size:13px;color:${TEXT_SECONDARY};">${fmtInt(m.qty)}</td>
            <td align="right" style="padding:9px 12px;font-size:13px;color:#fbbf24;font-weight:700;">${fmtEuro(m.value)}</td>
            <td align="right" style="padding:9px 12px;font-size:13px;color:${TEXT_SECONDARY};">${mwValue > 0 ? fmtPct(m.value / mwValue * 100) : '—'}</td>
        </tr>`).join('')}
    </table>` : '';
    const mwMaterialsSection = mwMaterialsTable ? sectionTitle('14501 — Top materials') + mwMaterialsTable : '';

    // 14501 configs
    const mwConfigsTable = mwConfigs.length > 0 ? `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background:${CARD_BG};border-radius:10px;overflow:hidden;">
        <tr style="background:rgba(148,163,184,0.08);">
            <th align="left"  style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">Config</th>
            <th align="right" style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">Qty</th>
            <th align="right" style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">Value</th>
        </tr>
        ${mwConfigs.map(c => `<tr style="border-top:1px solid ${BORDER};">
            <td style="padding:9px 12px;font-size:13px;color:${TEXT_MAIN};font-weight:600;">${escapeHtml(c.name)}</td>
            <td align="right" style="padding:9px 12px;font-size:13px;color:${TEXT_SECONDARY};">${fmtInt(c.qty)}</td>
            <td align="right" style="padding:9px 12px;font-size:13px;color:#fbbf24;font-weight:700;">${fmtEuro(c.value)}</td>
        </tr>`).join('')}
    </table>` : '';
    const mwConfigsSection = mwConfigsTable ? sectionTitle('14501 — Top configurations') + mwConfigsTable : '';

    // ─── Other warehouses summary ─────────────────────────────────
    const otherChartSection = otherStoresChartUrl
        ? sectionTitle('Other warehouses (summary)') + chartImage(otherStoresChartUrl, 'Other warehouses bar')
        : '';
    const otherTableRows = otherStores.map(s => {
        const pct = grandValue > 0 ? (s.value / grandValue * 100) : 0;
        return `<tr style="border-top:1px solid ${BORDER};">
            <td style="padding:9px 12px;font-size:13px;color:${TEXT_MAIN};font-weight:600;font-family:'SF Mono',Monaco,Menlo,monospace;">${escapeHtml(s.wh)}</td>
            <td align="right" style="padding:9px 12px;font-size:13px;color:${TEXT_SECONDARY};">${fmtInt(s.skuCount)}</td>
            <td align="right" style="padding:9px 12px;font-size:13px;color:${TEXT_SECONDARY};">${fmtInt(s.qty)}</td>
            <td align="right" style="padding:9px 12px;font-size:13px;color:#fbbf24;font-weight:700;">${fmtEuro(s.value)}</td>
            <td align="right" style="padding:9px 12px;font-size:13px;color:${TEXT_SECONDARY};">${fmtPct(pct)}</td>
        </tr>`;
    }).join('');
    const otherTable = otherStores.length > 0 ? `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background:${CARD_BG};border-radius:10px;overflow:hidden;">
        <tr style="background:rgba(148,163,184,0.08);">
            <th align="left"  style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">Warehouse</th>
            <th align="right" style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">SKUs</th>
            <th align="right" style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">Qty</th>
            <th align="right" style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">Value</th>
            <th align="right" style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">% of all</th>
        </tr>${otherTableRows}
    </table>` : '';
    const otherTableSection = otherTable ? sectionTitle('Other warehouses — detail') + otherTable : '';

    // ─── Global rollup (small) — context only ─────────────────────
    const globalContextSection = globalAging && globalAging.totalValue > 0 ? `
        ${sectionTitle('All warehouses combined — aging context')}
        <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background:${CARD_BG};border-radius:10px;overflow:hidden;">
            <tr style="background:rgba(148,163,184,0.08);">
                <th align="left"  style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">Age bucket</th>
                <th align="right" style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">Value</th>
                <th align="right" style="padding:10px 12px;font-size:10px;color:${TEXT_MUTED};font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">% global</th>
            </tr>
            ${ERP_AGE_BUCKETS.map(b => {
                const x = (globalAging.buckets[b.key]) || { value: 0 };
                const pct = globalAging.totalValue > 0 ? (x.value / globalAging.totalValue * 100) : 0;
                return `<tr style="border-top:1px solid ${BORDER};">
                    <td style="padding:9px 12px;font-size:12px;color:${TEXT_SECONDARY};"><span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${b.color};margin-right:6px;vertical-align:middle;"></span>${b.label}</td>
                    <td align="right" style="padding:9px 12px;font-size:12px;color:${TEXT_SECONDARY};">${fmtEuro(x.value)}</td>
                    <td align="right" style="padding:9px 12px;font-size:12px;color:${TEXT_SECONDARY};">${fmtPct(pct)}</td>
                </tr>`;
            }).join('')}
        </table>` : '';

    const body = focusBanner
        + mwKpiSection
        + mwJpNjpSection
        + mwAgingSection
        + mwAgingTableSection
        + mwBuyingChartSection
        + mwBuyingTableSection
        + mwMaterialsSection
        + mwConfigsSection
        + otherChartSection
        + otherTableSection
        + globalContextSection;

    const html = emailShell({
        accent: '#f59e0b',
        title: '🏪 ERP Dashboard — Main Warehouse 14501',
        subtitle: 'Inventory value, aging exposure, JP/NJP, categories, materials.',
        lastUpdatedLine: `Last updated ${fmtDate(lastUpdated)}`,
        heroBadge,
        body
    });
    return { subject, html, lastUpdated };
}

// ─── Resend send ────────────────────────────────────────────────────
async function sendViaResend(to, subject, html) {
    if (!RESEND_API_KEY) throw new Error('RESEND_API_KEY env var not set');
    const r = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${RESEND_API_KEY}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({
            from: FROM_ADDR,
            to: Array.isArray(to) ? to : [to],
            subject,
            html
        })
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) {
        const detail = body.message || body.name || JSON.stringify(body);
        throw new Error(`Resend ${r.status}: ${detail}`);
    }
    return body;
}

// ─── Orchestrator ───────────────────────────────────────────────────
async function runDigest(opts = {}) {
    const { test = false, scheduled = false, dashboard = null } = opts;
    if (!RESEND_API_KEY) {
        return { ok: false, error: 'RESEND_API_KEY env var not set on Netlify' };
    }

    let config;
    try { config = (await fbGet('emailDigestConfig')) || {}; }
    catch (e) { return { ok: false, error: 'Could not read emailDigestConfig: ' + e.message }; }

    const now = berlinNow();
    const results = [];

    if (scheduled && (now.dayOfWeek === 0 || now.dayOfWeek === 6)) {
        return { ok: true, skipped: 'weekend', berlinTime: `${now.dateKey} ${now.hhmm}` };
    }

    const keys = dashboard ? [dashboard] : ['warehouse', 'erp'];
    for (const key of keys) {
        const cfg = (config && config[key]) || {};
        const recipients = Array.isArray(cfg.recipients) ? cfg.recipients.filter(Boolean) : [];

        if (scheduled && !cfg.enabled) { results.push({ dashboard: key, skipped: 'disabled' }); continue; }
        if (recipients.length === 0) { results.push({ dashboard: key, skipped: 'no recipients configured' }); continue; }

        if (scheduled) {
            const cfgTime = cfg.time || '08:30';
            if (!isTimeReached(cfgTime, now.hhmm)) {
                results.push({ dashboard: key, skipped: 'too early', cfgTime, berlinTime: now.hhmm });
                continue;
            }
            try {
                const sentToday = await fbGet(`emailDigestLog/${now.dateKey}/${key}`);
                if (sentToday) { results.push({ dashboard: key, skipped: 'already sent today', sentAt: sentToday.sentAt }); continue; }
            } catch (e) { /* proceed if log read fails */ }
        }

        let payload;
        try {
            payload = key === 'warehouse' ? await buildWarehousePayload() : await buildErpPayload();
        } catch (e) {
            results.push({ dashboard: key, error: 'build failed: ' + e.message });
            continue;
        }
        if (!payload) {
            results.push({ dashboard: key, skipped: 'no dashboard data in Firebase yet' });
            continue;
        }

        try {
            const sent = await sendViaResend(recipients, payload.subject, payload.html);
            results.push({
                dashboard: key, sent: true, to: recipients,
                resendId: sent.id || null, lastUpdated: payload.lastUpdated,
                subject: payload.subject
            });
            if (scheduled) {
                try {
                    await fbSet(`emailDigestLog/${now.dateKey}/${key}`, {
                        sentAt: new Date().toISOString(),
                        to: recipients,
                        resendId: sent.id || null
                    });
                } catch (e) { /* dedup write failure isn't fatal */ }
            }
        } catch (e) {
            results.push({ dashboard: key, error: 'send failed: ' + e.message });
        }
    }

    return {
        ok: !results.some(r => r.error),
        anySent: results.some(r => r.sent),
        results,
        berlinTime: `${now.dateKey} ${now.hhmm}`,
        mode: scheduled ? 'scheduled' : (test ? 'test' : 'manual')
    };
}

module.exports = { runDigest };
