#!/usr/bin/env node
/**
 * noaa-tides — a tiny MCP server for tide-gauge sea-level data, US and worldwide.
 * (The name is historical: it started with NOAA only. The tools now cover three providers.)
 *
 *   NOAA CO-OPS  US gauges (ids like 8658120): monthly means, hourly water levels + tide predictions
 *   PSMSL        ~1,500 gauges worldwide (ids like psmsl:396): quality-controlled monthly RLR means,
 *                long records (some from the 1800s), updated once a year
 *   UHSLC        ~500 gauges worldwide (ids like uhslc:57): "fast delivery" daily and hourly data,
 *                usually up to 1-2 months ago (less quality control than PSMSL)
 *
 * Zero dependencies: needs only Node 18+. Speaks the Model Context Protocol over stdio
 * (newline-delimited JSON-RPC 2.0).
 *
 * Tools: geocode, find_stations, list_stations, get_monthly_mean, compute_trend,
 *        get_long_term_trend, get_water_levels, plot_sea_level, project_sea_level
 *
 * Downloads are cached in <agent folder>/data/cache for 10 days (an older cached copy is used
 * if the provider is unreachable). Offline fallbacks live in shared/data/builtin: 27 NOAA gauges
 * 2016-2025, and a PSMSL snapshot (station list, monthly anomalies 2006-2025, long-term trends).
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

// Shared by all agents. Downloads, cache and plots go to the folder of the agent that
// started this server (its working directory, or SEALEVEL_WORKDIR); offline data lives
// next to this file in shared/data/builtin.
const ROOT = path.resolve(process.env.SEALEVEL_WORKDIR || process.cwd());
const DATA = path.join(ROOT, 'data');
const CACHE = path.join(DATA, 'cache');
const BUILTIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'builtin');
const OUT = path.join(ROOT, 'outputs');
for (const d of [DATA, CACHE, OUT]) fs.mkdirSync(d, { recursive: true });

const NOAA = process.env.NOAA_API_BASE || 'https://api.tidesandcurrents.noaa.gov';
const PSMSL = process.env.PSMSL_BASE || 'https://psmsl.org';
const UHSLC = process.env.UHSLC_BASE || 'https://uhslc.soest.hawaii.edu';
const NOMINATIM = process.env.NOMINATIM_BASE || 'https://nominatim.openstreetmap.org';
const CACHE_DAYS = 10;
const UA = 'NCSU-MEAS-sealevel-demo/1.1 (teaching demo)';
const log = (...a) => process.stderr.write('[noaa-tides] ' + a.join(' ') + '\n');
const readJSON = f => JSON.parse(fs.readFileSync(f, 'utf8'));
const builtin = name => readJSON(path.join(BUILTIN, name));

/* ---------------------------------------------------------------- cache + http */
async function cached(key, loader, label = 'provider') {
  const f = path.join(CACHE, key.replace(/[^\w.-]+/g, '_') + '.json');
  const age = fs.existsSync(f) ? (Date.now() - fs.statSync(f).mtimeMs) / 864e5 : null;
  if (age != null && age < CACHE_DAYS) return { value: readJSON(f), source: `cache (${age.toFixed(1)} days old)` };
  try {
    const value = await loader();
    fs.writeFileSync(f, JSON.stringify(value));
    return { value, source: `downloaded from ${label} (cached for 10 days)` };
  } catch (e) {
    // Provider unreachable: an old cached copy is better than nothing.
    if (age != null && !/no data|not found|wrong/i.test(e.message)) return { value: readJSON(f), source: `cache (${age.toFixed(0)} days old; ${label} unreachable)` };
    throw e;
  }
}
async function http(url, ms = 30000) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), ms);
  try {
    let r;
    try { r = await fetch(url, { signal: ctl.signal, headers: { 'User-Agent': UA } }); }
    catch (e) { throw new Error(`${new URL(url).host} unreachable (${e.name === 'AbortError' ? 'timed out' : e.message})`); }
    if (r.status === 404) throw new Error('not found (HTTP 404)');
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.text();
  } finally { clearTimeout(t); }
}
const getJSON = async (url, ms) => JSON.parse(await http(url, ms));
/** ERDDAP CSV: line 1 = column names, line 2 = units, then data. */
async function erddap(query, ms) {
  let txt;
  try { txt = await http(`${UHSLC}/erddap/tabledap/${query}`, ms); }
  catch (e) { if (/404/.test(e.message)) throw new Error('no data for that station and period'); throw e; }
  const lines = txt.trim().split('\n'), cols = lines[0].split(',');
  return lines.slice(2).map(l => { const v = l.match(/("([^"]*)"|[^,]*)(,|$)/g).map(x => x.replace(/,$/, '').replace(/^"|"$/g, '')); return Object.fromEntries(cols.map((c, i) => [c, v[i]])); });
}

/* ---------------------------------------------------------------- ids */
/** NOAA ids are bare numbers (8658120). Worldwide ids carry a prefix: psmsl:396, uhslc:57. */
function parseId(id) {
  const s = String(id).trim();
  let m = s.match(/^psmsl[:\-_ ]?(\d+)$/i); if (m) return { src: 'psmsl', key: m[1], id: 'psmsl:' + m[1] };
  m = s.match(/^uhslc[:\-_ ]?(\d+)$/i); if (m) return { src: 'uhslc', key: m[1], id: 'uhslc:' + m[1] };
  m = s.match(/^(?:noaa[:\-_ ]?)?(\d{7})$/i); if (m) return { src: 'noaa', key: m[1], id: m[1] };
  throw new Error(`unknown station id "${s}". Use a NOAA id (7 digits, e.g. 8658120), psmsl:<n> or uhslc:<n> (from find_stations).`);
}
const PROVIDER = { noaa: 'NOAA CO-OPS', psmsl: 'PSMSL (Permanent Service for Mean Sea Level)', uhslc: 'UHSLC (University of Hawaii Sea Level Center)' };
const safe = id => String(id).replace(/[^\w.-]+/g, '_');

/* ---------------------------------------------------------------- station lists */
const COUNTRY = builtin('countries_iso3.json');                       // ISO3 -> name
const NAME2ISO = {};                                                  // upper-case catalogue names -> ISO3
for (const [k, v] of Object.entries(COUNTRY)) NAME2ISO[v.replace(/\s*\(.*\)$/, '').toUpperCase()] = k;
Object.assign(NAME2ISO, { 'NETHERLANDS, KINGDOM OF THE': 'NLD', 'KOREA, REPUBLIC OF': 'KOR', "KOREA, DEMOCRATIC PEOPLE'S REPUBLIC OF": 'PRK', 'TAIWAN, PROVINCE OF CHINA': 'TWN', 'IRAN, ISLAMIC REPUBLIC OF': 'IRN', 'TANZANIA, UNITED REPUBLIC OF': 'TZA', 'VENEZUELA, BOLIVARIAN REPUBLIC OF': 'VEN', 'VIET NAM': 'VNM', 'RUSSIAN FEDERATION': 'RUS', 'NAOERO': 'NRU', 'TÜRKİYE': 'TUR', 'FALKLAND ISLANDS (MALVINAS)': 'FLK', 'UNITED KINGDOM': 'GBR', 'MICRONESIA, FEDERATED STATES OF': 'FSM', 'UNITED STATES': 'USA', 'PUERTO RICO': 'PRI', 'VIRGIN ISLANDS, U.S.': 'VIR', 'GUAM': 'GUM', 'AMERICAN SAMOA': 'ASM', 'BERMUDA': 'BMU', 'QATAR': 'QAT', 'SAUDI ARABIA': 'SAU', 'IRAQ': 'IRQ', 'GREENLAND': 'GRL', 'GUERNSEY': 'GGY', 'GUYANA': 'GUY', 'GUINEA': 'GIN', 'SIERRA LEONE': 'SLE', 'BARBADOS': 'BRB', 'BELIZE': 'BLZ', 'SAINT LUCIA': 'LCA', 'SAINT KITTS AND NEVIS': 'KNA', 'SAINT VINCENT AND THE GRENADINES': 'VCT', 'UNITED ARAB EMIRATES': 'ARE', 'ANGOLA': 'AGO', 'CAMEROON': 'CMR', 'EQUATORIAL GUINEA': 'GNQ', 'SAO TOME AND PRINCIPE': 'STP', 'DJIBOUTI': 'DJI', 'MAURITANIA': 'MRT', 'CHRISTMAS ISLAND': 'CXR', 'HEARD ISLAND AND MCDONALD ISLANDS': 'HMD', 'SOUTH GEORGIA AND THE SOUTH SANDWICH ISLANDS': 'SGS', 'UNITED STATES MINOR OUTLYING ISLANDS': 'UMI' });
const countryName = iso => COUNTRY[iso] || iso;

let NOAA_ST = null, NOAA_SRC = '';
async function noaaStations() {
  if (NOAA_ST) return NOAA_ST;
  try {
    const r = await cached('stations_waterlevels', async () => {
      const j = await getJSON(`${NOAA}/mdapi/prod/webapi/stations.json?type=waterlevels`);
      return j.stations.map(s => ({ id: s.id, name: s.name, state: s.state || '', lat: +s.lat, lon: +s.lng }));
    }, 'NOAA');
    NOAA_ST = r.value; NOAA_SRC = 'NOAA: ' + r.source;
  } catch (e) { NOAA_ST = builtin('stations.json'); NOAA_SRC = 'NOAA: built-in list (NOAA unreachable)'; }
  NOAA_ST = NOAA_ST.map(s => ({ ...s, source: 'noaa', country: 'United States', iso3: 'USA' }));
  return NOAA_ST;
}

let PSMSL_ST = null, PSMSL_SRC = '';
async function psmslStations() {
  if (PSMSL_ST) return PSMSL_ST;
  try {
    const r = await cached('psmsl_stations', async () => {
      // filelist.txt: "id; lat; lon; name; coastline; station code; quality flag"
      const fl = await http(`${PSMSL}/data/obtaining/rlr.monthly.data/filelist.txt`);
      // catalogue.dat gives each station's country and the years with RLR (revised local reference) data
      const cat = await http(`${PSMSL}/data/obtaining/catalogue.dat`, 60000);
      const info = {}; let country = '', cur = null;
      for (const l of cat.split('\n')) {
        let m = l.match(/^\s{20,}\d{3}\s{2}(\S.*?)\s*$/);
        if (m && !/STATION|DATA|COMPLETENESS/.test(l)) { country = m[1]; continue; }
        m = l.match(/STATION ID\s*:\s*(\d+)/); if (m) { cur = m[1]; info[cur] = { country }; continue; }
        m = l.match(/RLR DATA FOR\s*:\s*(.*)$/); if (m && cur) { const ys = m[1].match(/\d{4}/g); if (ys) { info[cur].y0 = +ys[0]; info[cur].y1 = +ys[ys.length - 1]; } }
      }
      const out = [];
      for (const l of fl.split('\n')) {
        const p = l.split(';').map(s => s.trim()); if (p.length < 4 || !+p[0]) continue;
        const i = info[p[0]]; if (!i || !i.y0) continue;               // keep stations that have RLR data
        const iso3 = NAME2ISO[i.country] || i.country;
        out.push({ id: 'psmsl:' + p[0], name: titleCase(p[3]), source: 'psmsl', country: countryName(iso3), iso3, lat: +(+p[1]).toFixed(4), lon: +(+p[2]).toFixed(4), record: `${i.y0}-${i.y1}`, quality_flag: p[6] === 'Y' ? 'PSMSL flags possible quality problems' : undefined });
      }
      if (out.length < +(process.env.PSMSL_MIN_STATIONS || 500)) throw new Error('could not parse the PSMSL station list');
      return out;
    }, 'PSMSL');
    PSMSL_ST = r.value; PSMSL_SRC = 'PSMSL: ' + r.source;
  } catch (e) {
    log('PSMSL list failed:', e.message);
    PSMSL_ST = builtin('psmsl_stations.json').map(([n, name, iso3, lat, lon, y0, y1]) => ({ id: 'psmsl:' + n, name: titleCase(name), source: 'psmsl', country: countryName(iso3), iso3, lat, lon, record: `${y0}-${y1}` }));
    PSMSL_SRC = 'PSMSL: built-in snapshot, non-US gauges only (PSMSL unreachable)';
  }
  return PSMSL_ST;
}

let UHSLC_ST = null, UHSLC_SRC = '';
async function uhslcStations() {
  if (UHSLC_ST) return UHSLC_ST;
  try {
    const r = await cached('uhslc_stations', async () => {
      const list = await erddap('global_daily_fast.csv?uhslc_id,station_name,station_country,latitude,longitude&distinct()');
      let range = {};
      try { (await erddap('global_daily_fast.csv?uhslc_id,time&orderByMinMax(%22uhslc_id,time%22)', 60000)).forEach(x => { const y = +x.time.slice(0, 4); const r0 = range[x.uhslc_id] || (range[x.uhslc_id] = [y, y]); r0[0] = Math.min(r0[0], y); r0[1] = Math.max(r0[1], y); }); } catch { range = {}; }
      return list.map(s => {
        let lon = +s.longitude; if (lon > 180) lon -= 360;
        const iso3 = NAME2ISO[String(s.station_country).toUpperCase()] || (/united states/i.test(s.station_country) ? 'USA' : s.station_country);
        const rg = range[s.uhslc_id];
        return { id: 'uhslc:' + s.uhslc_id, name: s.station_name, source: 'uhslc', country: countryName(iso3), iso3, lat: +s.latitude, lon: +lon.toFixed(4), ...(rg ? { record: `${rg[0]}-${rg[1]}` } : {}) };
      });
    }, 'UHSLC');
    UHSLC_ST = r.value; UHSLC_SRC = 'UHSLC: ' + r.source;
  } catch (e) { log('UHSLC list failed:', e.message); UHSLC_ST = []; UHSLC_SRC = 'UHSLC: unreachable (' + e.message + ')'; }
  return UHSLC_ST;
}

async function stationsFor(source = 'all') {
  const want = source === 'all' || source === 'auto' ? ['noaa', 'psmsl', 'uhslc'] : [source];
  const lists = await Promise.all(want.map(s => s === 'noaa' ? noaaStations() : s === 'psmsl' ? psmslStations() : uhslcStations()));
  return lists.flat();
}
async function stationInfo(id) {
  const p = parseId(id);
  const list = p.src === 'noaa' ? await noaaStations() : p.src === 'psmsl' ? await psmslStations() : await uhslcStations();
  return list.find(s => s.id === p.id) || null;
}
const label = s => s ? (s.source === 'noaa' ? `${s.name}, ${s.state}` : `${s.name}, ${s.country}`) : '';
function titleCase(s) { return String(s).toLowerCase().replace(/(^|[\s(\/,.\-])(\p{L})/gu, (m, a, b) => a + b.toUpperCase()).replace(/\b(Ii|Iii|Iv)\b/g, x => x.toUpperCase()); }

const KM_PER_MI = 1.609344;
function km(a, b, c, d) { const R = 6371, r = Math.PI / 180, x = Math.sin((c - a) * r / 2) ** 2 + Math.cos(a * r) * Math.cos(c * r) * Math.sin((d - b) * r / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(x)); }
const round = (x, n = 1) => Math.round(x * 10 ** n) / 10 ** n;

/* ---------------------------------------------------------------- monthly data */
/** Returns { rows: [[year, month, meters|null], ...], source, datum } for any provider. */
async function monthlyMean(id, y0, y1) {
  const p = parseId(id);
  if (p.src === 'noaa') return noaaMonthly(p.key, y0, y1);
  const { rows, source } = p.src === 'psmsl' ? await psmslMonthly(p.key, y0, y1) : await uhslcMonthly(p.key, y0, y1);
  // PSMSL RLR and UHSLC levels sit on arbitrary local datums (e.g. ~7 m). Express them relative
  // to the mean of the requested period so the numbers are readable; trends are unaffected.
  const v = rows.filter(r => r[2] != null).map(r => r[2]);
  const mean = v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0;
  return { rows: rows.map(([y, m, x]) => [y, m, x == null ? null : round(x - mean, 4)]), source, datum: 'meters relative to the mean of this period' };
}
async function noaaMonthly(id, y0, y1) {
  try {
    const r = await cached(`monthly_${id}_${y0}_${y1}`, async () => {
      const j = await getJSON(`${NOAA}/api/prod/datagetter?product=monthly_mean&datum=MSL&units=metric&time_zone=gmt&format=json&application=NCSU_MEAS_demo&station=${id}&begin_date=${y0}0101&end_date=${y1}1231`);
      if (j.error || !j.data) throw new Error(j.error ? j.error.message : 'no data');
      return j.data.map(d => [+d.year, +d.month, d.MSL === '' ? null : +d.MSL]);
    }, 'NOAA');
    return { rows: r.value, source: 'NOAA CO-OPS, ' + r.source, datum: 'meters relative to station MSL datum' };
  } catch (e) {
    if (/no data|not found|wrong/i.test(e.message)) throw e;
    const snap = builtin('monthly_mean_2016_2025.json')[id];
    if (!snap) throw new Error(`NOAA unreachable (${e.message}) and no built-in data for ${id}`);
    const rows = snap.filter(r => r[0] >= y0 && r[0] <= y1);
    if (!rows.length) throw new Error('NOAA unreachable and built-in data only covers 2016-2025');
    return { rows, source: 'built-in NOAA copy, 2016-2025 (NOAA unreachable)', datum: 'meters relative to station MSL datum' };
  }
}
/** PSMSL RLR monthly file: "year.fraction;  value_mm; missing_days; flags", -99999 = missing. */
async function psmslRecord(key) {
  const r = await cached(`psmsl_${key}`, async () => {
    let txt;
    try { txt = await http(`${PSMSL}/data/obtaining/rlr.monthly.data/${key}.rlrdata`); }
    catch (e) { if (/404/.test(e.message)) throw new Error(`no data: PSMSL has no RLR monthly file for psmsl:${key}`); throw e; }
    const rows = [];
    for (const l of txt.split('\n')) {
      const p = l.split(';'); if (p.length < 2) continue;
      const t = +p[0], v = +p[1]; if (!isFinite(t)) continue;
      const y = Math.floor(t), m = Math.min(12, Math.max(1, Math.round((t - y) * 12 + 0.5)));
      rows.push([y, m, v === -99999 || !isFinite(v) ? null : v / 1000]);
    }
    if (!rows.length) throw new Error('no data in PSMSL file ' + key);
    return rows;
  }, 'PSMSL');
  return { rows: r.value, source: 'PSMSL RLR monthly means, ' + r.source };
}
async function psmslMonthly(key, y0, y1) {
  try {
    const { rows, source } = await psmslRecord(key);
    const sel = rows.filter(r => r[0] >= y0 && r[0] <= y1);
    if (!sel.some(r => r[2] != null)) throw new Error(`no data: PSMSL record for psmsl:${key} covers ${rows[0][0]}-${rows[rows.length - 1][0]}`);
    return { rows: sel, source };
  } catch (e) {
    if (/no data|not found/i.test(e.message)) throw e;
    const snap = builtin('psmsl_monthly_2006_2025.json'), s = snap.data[key];
    if (!s) throw new Error(`PSMSL unreachable (${e.message}) and no built-in data for psmsl:${key}`);
    const rows = s.split(',').map((v, i) => [snap.start[0] + Math.floor(i / 12), 1 + (i % 12), v === '' ? null : +v / 1000]).filter(r => r[0] >= y0 && r[0] <= y1);
    if (!rows.length) throw new Error('PSMSL unreachable and the built-in snapshot only covers 2006-2025');
    return { rows, source: 'built-in PSMSL snapshot, 2006-2025 (PSMSL unreachable)' };
  }
}
/** UHSLC fast-delivery daily means -> monthly means (months with >= 20 days of data). */
async function uhslcMonthly(key, y0, y1) {
  const r = await cached(`uhslc_daily_${key}_${y0}_${y1}`, async () => {
    const rows = await erddap(`global_daily_fast.csv?time,sea_level&uhslc_id=${key}&time%3E=${y0}-01-01&time%3C=${y1}-12-31T23:59:59Z`, 60000);
    const acc = {};
    for (const x of rows) { const v = +x.sea_level; if (!isFinite(v) || v < -9000) continue; const k = x.time.slice(0, 7); (acc[k] = acc[k] || []).push(v); }
    const out = [];
    for (let y = y0; y <= y1; y++) for (let m = 1; m <= 12; m++) {
      const a = acc[`${y}-${String(m).padStart(2, '0')}`];
      if (a || out.length) out.push([y, m, a && a.length >= 20 ? round(a.reduce((s, v) => s + v, 0) / a.length / 1000, 4) : null]);
    }
    while (out.length && out[out.length - 1][2] == null) out.pop();
    if (!out.length) throw new Error(`no data for uhslc:${key} in ${y0}-${y1}`);
    return out;
  }, 'UHSLC');
  return { rows: r.value, source: 'UHSLC fast-delivery daily data averaged to months, ' + r.source };
}
function writeCSV(id, y0, y1, rows) {
  const f = path.join(DATA, `monthly_mean_${safe(id)}_${y0}_${y1}.csv`);
  fs.writeFileSync(f, 'year,month,msl_m\n' + rows.map(r => `${r[0]},${r[1]},${r[2] ?? ''}`).join('\n') + '\n');
  return path.relative(ROOT, f);
}
const span = rows => { const y = rows.filter(r => r[2] != null).map(r => r[0]); return [Math.min(...y), Math.max(...y)]; };

/** Remove the mean seasonal cycle, fit OLS, 95% CI corrected for lag-1 autocorrelation. */
function analyze(rows) {
  const ok = rows.filter(r => r[2] != null && isFinite(r[2])).map(([y, m, v]) => ({ y, m, v, t: y + (m - 0.5) / 12 }));
  if (ok.length < 24) throw new Error(`only ${ok.length} months of data`);
  const clim = {}; for (let m = 1; m <= 12; m++) { const v = ok.filter(r => r.m === m).map(r => r.v); clim[m] = v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0; }
  const an = ok.map(r => ({ ...r, a: r.v - clim[r.m] }));
  const n = an.length, mt = an.reduce((s, r) => s + r.t, 0) / n, ma = an.reduce((s, r) => s + r.a, 0) / n;
  let sxx = 0, sxy = 0; an.forEach(r => { sxx += (r.t - mt) ** 2; sxy += (r.t - mt) * (r.a - ma); });
  const b = sxy / sxx, a0 = ma - b * mt, res = an.map(r => r.a - (a0 + b * r.t));
  const s2 = res.reduce((s, e) => s + e * e, 0) / (n - 2);
  let num = 0, den = 0; for (let i = 1; i < n; i++) num += res[i] * res[i - 1]; for (const e of res) den += e * e;
  const r1 = Math.max(0, num / den), neff = Math.max(3, n * (1 - r1) / (1 + r1));
  const se = Math.sqrt(s2 / sxx) * Math.sqrt((n - 2) / (neff - 2));
  const smooth = an.map((r, i) => { const w = an.slice(Math.max(0, i - 5), i + 7); return w.length >= 12 ? { t: r.t, a: w.reduce((s, x) => s + x.a, 0) / w.length } : null; }).filter(Boolean);
  const top = [...an].sort((p, q) => q.v - p.v)[0], low = [...an].sort((p, q) => p.v - q.v)[0];
  const years = {}; an.forEach(r => (years[r.y] = years[r.y] || []).push(r.a));
  const annual = Object.entries(years).filter(([, v]) => v.length >= 10).map(([y, v]) => ({ year: +y, anomaly_mm: round(1000 * v.reduce((a, b) => a + b, 0) / v.length) }));
  return { an, smooth, a0, b, n, r1, trend: b * 1000, ci95: 1.96 * se * 1000, top, low, annual, t0: an[0].t, t1: an[n - 1].t };
}
async function longTerm(id) {
  const p = parseId(id);
  if (p.src === 'noaa') {
    try {
      const r = await cached('long_term_trends', async () => {
        const j = await getJSON(`${NOAA}/dpapi/prod/webapi/product/sealvltrends.json?affil=US`);
        return Object.fromEntries(j.SeaLvlTrends.map(x => [x.stationId, { trend: round(x.trend * 2.54, 2), ci95: round(x.trendError * 2.54, 2), start: +x.startDate.slice(-4), end: +x.endDate.slice(-4) }]));
      }, 'NOAA');
      return { v: r.value[p.key], source: "NOAA's published trend (sealvltrends), " + r.source };
    } catch (e) {
      return { v: builtin('long_term_trends.json')[p.key], source: "NOAA's published trend, built-in copy (Nov 2026)" };
    }
  }
  // PSMSL / UHSLC publish no official trend list here, so fit the whole record the same way
  // compute_trend does (seasonal cycle removed, OLS, lag-1 adjusted 95% CI).
  try {
    const { rows, source } = p.src === 'psmsl' ? await psmslRecord(p.key) : await uhslcMonthly(p.key, +(((await stationInfo(id))?.record || '1900').slice(0, 4)), new Date().getUTCFullYear());
    const A = analyze(rows), [a, b] = span(rows);
    return { v: { trend: round(A.trend, 2), ci95: round(A.ci95, 2), start: a, end: b, months: A.n }, source: `computed here from the full record (${source})` };
  } catch (e) {
    const lt = p.src === 'psmsl' ? builtin('psmsl_long_term_trends.json')[p.key] : null;
    if (lt) return { v: { trend: lt[0], ci95: lt[1], start: lt[2], end: lt[3] }, source: 'built-in PSMSL snapshot (PSMSL unreachable)' };
    throw e;
  }
}

/* ---------------------------------------------------------------- hourly data */
/** Least-squares fit of the 8 main tidal constituents; returns predicted tide at each time. */
const CONST_DEG_PER_HR = { M2: 28.9841042, S2: 30, N2: 28.4397295, K2: 30.0821373, K1: 15.0410686, O1: 13.9430356, P1: 14.9589314, Q1: 13.3986609 };
function tideFit(t, y) {               // t: hours, y: meters (null = gap)
  const w = Object.values(CONST_DEG_PER_HR).map(d => d * Math.PI / 180), P = 1 + 2 * w.length;
  const basis = h => [1, ...w.flatMap(o => [Math.cos(o * h), Math.sin(o * h)])];
  const A = Array.from({ length: P }, () => new Array(P).fill(0)), b = new Array(P).fill(0);
  t.forEach((h, i) => { if (y[i] == null) return; const f = basis(h); for (let r = 0; r < P; r++) { b[r] += f[r] * y[i]; for (let c = 0; c < P; c++) A[r][c] += f[r] * f[c]; } });
  for (let c = 0; c < P; c++) {        // Gauss-Jordan with partial pivoting
    let piv = c; for (let r = c + 1; r < P; r++) if (Math.abs(A[r][c]) > Math.abs(A[piv][c])) piv = r;
    [A[c], A[piv]] = [A[piv], A[c]]; [b[c], b[piv]] = [b[piv], b[c]];
    for (let r = 0; r < P; r++) if (r !== c) { const k = A[r][c] / A[c][c]; for (let j = c; j < P; j++) A[r][j] -= k * A[c][j]; b[r] -= k * b[c]; }
  }
  const coef = b.map((v, i) => v / A[i][i]);
  return t.map(h => basis(h).reduce((s, f, i) => s + f * coef[i], 0));
}
const ymd = s => `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
async function noaaHourly(id, begin, end) {
  const q = p => `${NOAA}/api/prod/datagetter?product=${p}&datum=MLLW&units=metric&time_zone=gmt&format=json&application=NCSU_MEAS_demo&station=${id}&begin_date=${begin}&end_date=${end}&interval=h`;
  const r = await cached(`wl_${id}_${begin}_${end}`, async () => {
    const [o, p] = await Promise.all([getJSON(q('hourly_height')), getJSON(q('predictions'))]);
    if (o.error) throw new Error(o.error.message);
    const pred = Object.fromEntries((p.predictions || []).map(x => [x.t, +x.v]));
    return o.data.map(x => [x.t, x.v === '' ? null : +x.v, pred[x.t] ?? null]);
  }, 'NOAA');
  return { rows: r.value, source: 'NOAA CO-OPS hourly heights and tide predictions, ' + r.source, datum: 'meters above MLLW', tide: 'NOAA official tide prediction' };
}
async function uhslcHourly(key, begin, end) {
  // Fetch 30 extra days on each side so the tide fit is not dominated by the storm itself.
  const b = new Date(ymd(begin) + 'T00:00:00Z'), e = new Date(ymd(end) + 'T23:00:00Z');
  const b0 = new Date(b.getTime() - 30 * 864e5), e0 = new Date(e.getTime() + 30 * 864e5);
  const r = await cached(`uhslc_hourly_${key}_${begin}_${end}`, async () => {
    const rows = await erddap(`global_hourly_fast.csv?time,sea_level&uhslc_id=${key}&time%3E=${b0.toISOString().slice(0, 19)}Z&time%3C=${e0.toISOString().slice(0, 19)}Z`, 60000);
    const t0 = b0.getTime();
    const T = rows.map(x => (Date.parse(x.time) - t0) / 36e5), Y = rows.map(x => { const v = +x.sea_level; return isFinite(v) && v > -9000 ? v / 1000 : null; });
    if (Y.filter(v => v != null).length < 24 * 20) throw new Error(`no data: too few hourly values for uhslc:${key} around these dates`);
    const P = tideFit(T, Y), mean = Y.filter(v => v != null).reduce((s, v, _, a) => s + v / a.length, 0);
    return rows.map((x, i) => [x.time.replace('T', ' ').slice(0, 16), Y[i] == null ? null : round(Y[i] - mean, 3), round(P[i] - mean, 3)])
      .filter(x => { const t = Date.parse(x[0].replace(' ', 'T') + 'Z'); return t >= b.getTime() && t <= e.getTime(); });
  }, 'UHSLC');
  return { rows: r.value, source: 'UHSLC fast-delivery hourly data, ' + r.source, datum: 'meters relative to the mean of a 2-month window around the event', tide: 'harmonic tide fit (8 constituents) computed here, so surge is approximate' };
}

/* ---------------------------------------------------------------- near-future outlook */
/** Whole monthly record for any provider (NOAA from 1900, PSMSL file, UHSLC from its first year). */
async function fullRecord(id) {
  const p = parseId(id), now = new Date().getUTCFullYear();
  if (p.src === 'noaa') return noaaMonthly(p.key, 1900, now);
  if (p.src === 'psmsl') return psmslRecord(p.key);
  return uhslcMonthly(p.key, +(((await stationInfo(id))?.record || '1900').slice(0, 4)), now);
}
/** Least squares y = sum c_k (t - t0)^k, k = 0..deg, with SEs inflated for lag-1 autocorrelation. */
function polyfit(t, y, deg, t0) {
  const P = deg + 1, X = t.map(v => Array.from({ length: P }, (_, k) => (v - t0) ** k));
  const A = Array.from({ length: P }, (_, r) => Array.from({ length: P }, (_, c) => X.reduce((s, x) => s + x[r] * x[c], 0)));
  const b = Array.from({ length: P }, (_, r) => X.reduce((s, x, i) => s + x[r] * y[i], 0));
  const inv = A.map((row, i) => [...row, ...Array.from({ length: P }, (_, j) => +(i === j))]);
  for (let c = 0; c < P; c++) {
    let pv = c; for (let r = c + 1; r < P; r++) if (Math.abs(inv[r][c]) > Math.abs(inv[pv][c])) pv = r;
    [inv[c], inv[pv]] = [inv[pv], inv[c]];
    const d = inv[c][c]; for (let j = 0; j < 2 * P; j++) inv[c][j] /= d;
    for (let r = 0; r < P; r++) if (r !== c) { const k = inv[r][c]; for (let j = 0; j < 2 * P; j++) inv[r][j] -= k * inv[c][j]; }
  }
  const Ai = inv.map(r => r.slice(P)), coef = Ai.map(r => r.reduce((s, v, j) => s + v * b[j], 0));
  const fit = X.map(x => x.reduce((s, v, k) => s + v * coef[k], 0)), res = y.map((v, i) => v - fit[i]), n = y.length;
  const s2 = res.reduce((s, e) => s + e * e, 0) / (n - P);
  let num = 0, den = 0; for (let i = 1; i < n; i++) num += res[i] * res[i - 1]; for (const e of res) den += e * e;
  const r1 = den > 0 ? Math.max(0, num / den) : 0, infl = (n - P) / Math.max(1, n * (1 - r1) / (1 + r1) - P);
  const cov = Ai.map(r => r.map(v => v * s2 * Math.max(1, infl)));
  return { coef, cov, sd: Math.sqrt(s2), r1, n };
}
const interp = (pts, x) => { for (let i = 1; i < pts.length; i++) if (x <= pts[i][0]) { const [x0, y0] = pts[i - 1], [x1, y1] = pts[i]; return y0 + (y1 - y0) * (x - x0) / (x1 - x0); } return pts[pts.length - 1][1]; };
/** NOAA 2022 Interagency Sea Level Rise Technical Report scenarios for a US gauge (cm, relative to 2005). */
async function noaaScenarios(noaaId, from, to) {
  const r = await cached(`slr_projections_${noaaId}`, async () => {
    const j = await getJSON(`${NOAA}/dpapi/prod/webapi/product/slr_projections.json?station=${noaaId}`);
    if (!j.SlrProjections || !j.SlrProjections.length) throw new Error('no data: NOAA has no projections for ' + noaaId);
    return j.SlrProjections.map(x => [x.scenario, +x.projectionYear, +x.projectionRsl, +x.projectionCiLow, +x.projectionCiHigh]);
  }, 'NOAA');
  const out = [];
  for (const sc of ['Low', 'Intermediate-Low', 'Intermediate', 'Intermediate-High', 'High']) {
    const rows = r.value.filter(x => x[0] === sc).sort((a, b) => a[1] - b[1]); if (!rows.length) continue;
    const at = (k, y) => interp(rows.map(x => [x[1], x[k]]), y);
    out.push({ scenario: sc, rise_mm: Math.round(10 * (at(2, to) - at(2, from))), [`level_${to}_vs_2005_cm`]: round(at(2, to)), likely_range_cm: [round(at(3, to)), round(at(4, to))] });
  }
  return { scenarios: out, source: 'NOAA 2022 Interagency Sea Level Rise Technical Report (Sweet et al. 2022), via the CO-OPS API, ' + r.source };
}
async function outlook({ station_id, years_ahead = 10, window_years = 30 }) {
  const p = parseId(station_id), N = Math.max(1, Math.min(30, Math.round(years_ahead))), W = Math.max(15, Math.min(60, Math.round(window_years)));
  const { rows, source } = await fullRecord(station_id);
  const A = analyze(rows), thisYear = new Date().getUTCFullYear();
  const ann = A.annual.filter(a => a.year < thisYear);         // complete years only: annual means of deseasonalized anomalies (mm)
  if (ann.length < 15) throw new Error(`only ${ann.length} complete years of data; need at least 15 for an outlook`);
  const last = ann[ann.length - 1].year, to = last + N, recent = ann.filter(a => a.year > last - W);
  const T = a => a.map(x => x.year + 0.5), Y = a => a.map(x => x.anomaly_mm), t0 = last + 0.5;
  // 1) Linear rate over the recent window, extrapolated from the trend line's value at the last year.
  const L = polyfit(T(recent), Y(recent), 1, t0), rate = L.coef[1], seRate = Math.sqrt(L.cov[1][1]);
  const trendRise = rate * N, trendCI = 1.96 * seRate * N, yearCI = 1.96 * Math.sqrt(L.sd ** 2 + (seRate * N) ** 2);
  // 2) Same, over the whole record (the classic "past rate continues").
  const F = polyfit(T(ann), Y(ann), 1, t0), rateF = F.coef[1], seF = Math.sqrt(F.cov[1][1]);
  // 3) Quadratic (acceleration) over the last 60 years or the whole record if shorter.
  const qa = ann.filter(a => a.year > last - 60), Q = polyfit(T(qa), Y(qa), 2, t0);
  const accel = 2 * Q.coef[2], seAcc = 2 * Math.sqrt(Q.cov[2][2]), qRise = Q.coef[1] * N + Q.coef[2] * N * N;
  const st = await stationInfo(station_id);
  const res = {
    station_id: p.id, name: st ? label(st) : p.id, record_used: `${ann[0].year}-${last} (${ann.length} complete years)`,
    outlook: `${last} to ${to} (${N} years past the last complete year of data)`,
    recent_linear: { window: `${recent[0].year}-${last}`, rate_mm_per_yr: round(rate), ci95: round(1.96 * seRate), rise_by_trend_mm: round(trendRise), trend_rise_range_mm: [round(trendRise - trendCI), round(trendRise + trendCI)],
      single_year_range_mm: [round(trendRise - yearCI), round(trendRise + yearCI)], note: `the ${to} annual mean could sit anywhere in single_year_range because year-to-year swings (sd ${round(L.sd)} mm) are large next to ${N} years of trend` },
    full_record_linear: { window: `${ann[0].year}-${last}`, rate_mm_per_yr: round(rateF), ci95: round(1.96 * seF), rise_mm: round(rateF * N) },
    with_acceleration: { window: `${qa[0].year}-${last}`, acceleration_mm_per_yr2: round(accel, 3), ci95: round(1.96 * seAcc, 3), rate_now_mm_per_yr: round(Q.coef[1]), rise_mm: round(qRise),
      significant: Math.abs(accel) > 1.96 * seAcc, note: 'sensitivity test only: acceleration from one gauge is noisy and extrapolating a curve is risky' },
    caveats: ['Statistical extrapolation assumes the past behaviour continues; it is not a physical projection.',
      'Tide-gauge rates are relative: they include vertical land motion (subsidence or uplift).',
      'For planning, use official scenarios (NOAA 2022 in the US; IPCC AR6 via the NASA Sea Level Projection Tool elsewhere).'],
    source,
  };
  // Official US scenarios: use the NOAA gauge, or the NOAA twin of a PSMSL/UHSLC gauge.
  let nid = p.src === 'noaa' ? p.key : null;
  if (!nid && st) { const twin = (await noaaStations()).find(s => km(s.lat, s.lon, st.lat, st.lon) < 3); if (twin) nid = twin.id; }
  if (nid) { try { res.noaa_2022_scenarios = await noaaScenarios(nid, last, to); } catch (e) { res.noaa_2022_scenarios = { error: e.message }; } }
  else res.official_projections = 'NOAA scenarios cover US gauges only. For this gauge, point the user to the NASA Sea Level Projection Tool (IPCC AR6): https://sealevel.nasa.gov/ipcc-ar6-sea-level-projection-tool';
  // Plot: annual means, recent linear fit + range, quadratic, and NOAA Intermediate if available.
  res.file = path.relative(ROOT, writeOutlookSVG(p.id, st ? st.name.split(',')[0] : p.id, ann, last, N, L, Q, res));
  return res;
}
function writeOutlookSVG(id, name, ann, last, N, L, Q, res) {
  const W = 960, H = 480, Lm = 70, R = 30, T = 50, B = 60, pw = W - Lm - R, ph = H - T - B;
  const hist = ann.filter(a => a.year > last - 50), to = last + N, t0 = last + 0.5;
  const lin = y => L.coef[0] + L.coef[1] * (y + 0.5 - t0), quad = y => L.coef[0] + Q.coef[1] * (y + 0.5 - t0) + Q.coef[2] * (y + 0.5 - t0) ** 2; // drawn from the same 'now' as the linear line
  const band = y => 1.96 * Math.sqrt(L.sd ** 2 + (Math.sqrt(L.cov[1][1]) * (y - last)) ** 2);
  const yrs = []; for (let y = last; y <= to; y++) yrs.push(y);
  const ys = [...hist.map(a => a.anomaly_mm), ...yrs.flatMap(y => [lin(y) + band(y), lin(y) - band(y), quad(y)])];
  const noaaI = res.noaa_2022_scenarios?.scenarios?.find(s => s.scenario === 'Intermediate');
  const sc = res.noaa_2022_scenarios?.scenarios || [], scLo = sc.length ? Math.min(...sc.map(x => x.rise_mm)) : null, scHi = sc.length ? Math.max(...sc.map(x => x.rise_mm)) : null;
  if (noaaI) ys.push(lin(last) + scLo, lin(last) + scHi);
  const x0 = hist[0].year, x1 = to + 1, y0 = Math.floor(Math.min(...ys) / 50) * 50, y1 = Math.ceil(Math.max(...ys) / 50) * 50;
  const X = t => Lm + (t - x0) / (x1 - x0) * pw, Y = v => T + (1 - (v - y0) / (y1 - y0)) * ph;
  let g = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" font-family="Helvetica,Arial,sans-serif" font-size="13"><rect width="${W}" height="${H}" fill="#fcfcfb"/>
<text x="${Lm}" y="28" font-size="17" font-weight="600" fill="#0b0b0b">${esc(name)}: annual mean sea level and a ${N}-year outlook</text>`;
  const ystep = (y1 - y0) > 400 ? 100 : 50;
  for (let v = y0; v <= y1; v += ystep) g += `<line x1="${Lm}" x2="${Lm + pw}" y1="${Y(v)}" y2="${Y(v)}" stroke="#e6e5e0"/><text x="${Lm - 8}" y="${Y(v) + 4}" text-anchor="end" fill="#52514e">${v}</text>`;
  for (let t = Math.ceil(x0 / 10) * 10; t <= x1; t += 10) g += `<text x="${X(t)}" y="${T + ph + 20}" text-anchor="middle" fill="#52514e">${t}</text>`;
  g += `<text transform="translate(18,${T + ph / 2}) rotate(-90)" text-anchor="middle" fill="#52514e">Annual mean anomaly (mm)</text>`;
  g += `<rect x="${X(last + 0.5)}" y="${T}" width="${X(x1) - X(last + 0.5)}" height="${ph}" fill="#eef3f6"/><text x="${X(last + 0.5) + 6}" y="${T + 16}" fill="#52514e" font-size="12">outlook</text>`;
  g += `<polygon fill="#2a78d6" fill-opacity="0.18" points="${yrs.map(y => `${X(y + 0.5)},${Y(lin(y) + band(y))}`).join(' ')} ${[...yrs].reverse().map(y => `${X(y + 0.5)},${Y(lin(y) - band(y))}`).join(' ')}"/>`;
  g += `<polyline fill="none" stroke="#7a7974" stroke-width="1.5" points="${hist.map(a => `${X(a.year + 0.5)},${Y(a.anomaly_mm)}`).join(' ')}"/>`;
  hist.forEach(a => g += `<circle cx="${X(a.year + 0.5)}" cy="${Y(a.anomaly_mm)}" r="2.5" fill="#7a7974"/>`);
  const yl0 = last - L.n + 1;
  g += `<line x1="${X(yl0 + 0.5)}" y1="${Y(lin(yl0))}" x2="${X(to + 0.5)}" y2="${Y(lin(to))}" stroke="#2a78d6" stroke-width="2.5"/>`;
  g += `<polyline fill="none" stroke="#eb6834" stroke-width="2" stroke-dasharray="6 4" points="${yrs.map(y => `${X(y + 0.5)},${Y(quad(y))}`).join(' ')}"/>`;
  if (noaaI) g += `<line x1="${X(to + 0.5)}" x2="${X(to + 0.5)}" y1="${Y(lin(last) + scLo)}" y2="${Y(lin(last) + scHi)}" stroke="#1baf7a" stroke-width="3"/><circle cx="${X(to + 0.5)}" cy="${Y(lin(last) + noaaI.rise_mm)}" r="6" fill="#1baf7a"/>`;
  const leg = [['#2a78d6', `recent ${L.n}-yr rate ${res.recent_linear.rate_mm_per_yr} mm/yr, shaded: range for a single year`], ['#eb6834', 'with acceleration (sensitivity test)'], ...(noaaI ? [['#1baf7a', 'NOAA 2022 scenarios: dot Intermediate, bar Low to High']] : [])];
  leg.forEach(([c, t], i) => g += `<rect x="${Lm + 10}" y="${T + 30 + i * 20}" width="14" height="4" fill="${c}"/><text x="${Lm + 30}" y="${T + 36 + i * 20}" fill="#0b0b0b" font-size="12">${esc(t)}</text>`);
  g += `<text x="${Lm}" y="${H - 12}" fill="#7a7974" font-size="11">Statistical extrapolation of the gauge record, not a physical projection. Relative sea level (includes land motion).</text></svg>`;
  const f = path.join(OUT, `outlook_${safe(id)}_${last}_${to}.svg`); fs.writeFileSync(f, g); return f;
}

/* ---------------------------------------------------------------- SVG plot */
const PALETTE = ['#2a78d6', '#eb6834', '#1baf7a', '#eda100'];
function svgChart(series, title, credit) {
  const W = 960, H = 480, L = 70, R = 170, T = 50, B = 50, pw = W - L - R, ph = H - T - B;
  const xs = series.flatMap(s => s.A.smooth.map(p => p.t)), ys = series.flatMap(s => [...s.A.smooth.map(p => p.a * 1000), (s.A.a0 + s.A.b * s.A.t0) * 1000, (s.A.a0 + s.A.b * s.A.t1) * 1000]);
  const x0 = Math.floor(Math.min(...xs)), x1 = Math.ceil(Math.max(...xs));
  const step = (Math.max(...ys) - Math.min(...ys)) > 200 ? 50 : 20;
  const y0 = Math.floor(Math.min(...ys) / step) * step, y1 = Math.ceil(Math.max(...ys) / step) * step;
  const X = t => L + (t - x0) / (x1 - x0) * pw, Y = v => T + (1 - (v - y0) / (y1 - y0)) * ph;
  let g = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" font-family="Helvetica,Arial,sans-serif" font-size="13">
<rect width="${W}" height="${H}" fill="#fcfcfb"/><text x="${L}" y="28" font-size="17" font-weight="600" fill="#0b0b0b">${esc(title)}</text>`;
  for (let v = y0; v <= y1; v += step) g += `<line x1="${L}" x2="${L + pw}" y1="${Y(v)}" y2="${Y(v)}" stroke="#e6e5e0"/><text x="${L - 8}" y="${Y(v) + 4}" text-anchor="end" fill="#52514e">${v}</text>`;
  const xstep = (x1 - x0) > 60 ? 20 : (x1 - x0) > 30 ? 10 : (x1 - x0) > 12 ? 5 : 1;
  for (let t = Math.ceil(x0 / xstep) * xstep; t <= x1; t += xstep) g += `<line x1="${X(t)}" x2="${X(t)}" y1="${T}" y2="${T + ph}" stroke="#e6e5e0"/><text x="${X(t)}" y="${T + ph + 20}" text-anchor="middle" fill="#52514e">${t}</text>`;
  g += `<text transform="translate(18,${T + ph / 2}) rotate(-90)" text-anchor="middle" fill="#52514e">Sea level anomaly (mm), seasonal cycle removed</text>`;
  if (y0 < 0 && y1 > 0) g += `<line x1="${L}" x2="${L + pw}" y1="${Y(0)}" y2="${Y(0)}" stroke="#7a7974"/>`;
  series.forEach((s, i) => {
    const c = PALETTE[i % 4], A = s.A;
    g += `<polyline fill="none" stroke="${c}" stroke-width="2" points="${A.smooth.map(p => `${X(p.t).toFixed(1)},${Y(p.a * 1000).toFixed(1)}`).join(' ')}"/>`;
    g += `<line x1="${X(A.t0)}" y1="${Y((A.a0 + A.b * A.t0) * 1000)}" x2="${X(A.t1)}" y2="${Y((A.a0 + A.b * A.t1) * 1000)}" stroke="${c}" stroke-width="1.5" stroke-dasharray="6 4"/>`;
    g += `<rect x="${L + pw + 16}" y="${T + 6 + i * 40}" width="14" height="3" fill="${c}"/><text x="${L + pw + 36}" y="${T + 11 + i * 40}" fill="#0b0b0b" font-weight="600">${esc(s.label.length > 20 ? s.label.slice(0, 19) + '…' : s.label)}</text><text x="${L + pw + 36}" y="${T + 27 + i * 40}" fill="#52514e" font-size="12">${A.trend >= 0 ? '+' : ''}${A.trend.toFixed(1)} ± ${A.ci95.toFixed(1)} mm/yr</text>`;
  });
  g += `<text x="${L}" y="${H - 10}" fill="#7a7974" font-size="11">Solid: 12-month running mean. Dashed: linear trend (95% CI in legend). Data: ${esc(credit)}.</text></svg>`;
  return g;
}
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');

/* ---------------------------------------------------------------- tools */
const ID_HELP = 'Station id from find_stations: a NOAA id (e.g. 8658120), psmsl:<n> or uhslc:<n>';
const periodNote = (rows, y0, y1) => { const [a, b] = span(rows); return (a > y0 || b < y1) ? { note: `requested ${y0}-${y1}, data available only for ${a}-${b}` } : {}; };
const SOURCE_ENUM = { type: 'string', enum: ['auto', 'noaa', 'psmsl', 'uhslc'], default: 'auto', description: 'auto = all three providers; noaa = US only; psmsl = worldwide monthly, long records to 2025; uhslc = worldwide daily/hourly, up to ~1-2 months ago' };

const TOOLS = [
  { name: 'geocode', description: 'Convert any place name in the world to latitude/longitude and country (OpenStreetMap). Include the state or country for clarity, e.g. "Duck, NC" or "Hong Kong". If the name matches places far apart (e.g. Portland, Maine and Portland, Oregon), the result has ambiguous: true and alternatives: ask the user which one they mean unless the conversation already makes it clear.',
    inputSchema: { type: 'object', properties: { place: { type: 'string' } }, required: ['place'] },
    async run({ place }) {
      const raw = String(place).trim(), m = raw.match(/^(.*?)[,\s]+([A-Za-z]{2})$/);
      if (m) {   // "Duck, NC": a NOAA gauge name plus its state needs no lookup
        const st = (await noaaStations()).find(s => s.name.toLowerCase() === m[1].toLowerCase() && s.state === m[2].toUpperCase());
        if (st) return { place, lat: st.lat, lon: st.lon, country: 'United States', label: `${st.name}, ${st.state} (NOAA gauge ${st.id})` };
      }
      const r = await cached('geo2_' + raw.toLowerCase(), async () => {
        const j = await getJSON(`${NOMINATIM}/search?format=json&limit=6&addressdetails=1&accept-language=en&q=${encodeURIComponent(raw)}`);
        if (!j[0]) throw new Error('place not found: ' + raw + '. Ask the user to check the spelling or add a state or country.');
        const one = x => ({ kind: `${x.class}/${x.type}`, lat: +x.lat, lon: +x.lon, country: x.address?.country || '', region: x.address?.state || x.address?.province || x.address?.region || x.address?.county || '', label: x.display_name.split(',').slice(0, 3).join(',').trim() });
        const top = one(j[0]), alts = [];
        for (const x of j.slice(1).map(one)) {
          if (km(top.lat, top.lon, x.lat, x.lon) < 150) continue;                       // same place, different feature
          if (alts.some(a => km(a.lat, a.lon, x.lat, x.lon) < 150)) continue;
          alts.push(x);
        }
        return { ...top, alternatives: alts.slice(0, 4) };
      }, 'OpenStreetMap');
      const v = r.value, qualified = /,/.test(raw) || /\s[A-Z]{2}$/.test(raw);
      const out = { place, lat: v.lat, lon: v.lon, country: v.country, region: v.region, label: v.label };
      // Only alternatives that are towns or cities with a tide gauge within 50 miles matter here.
      const gauges = await stationsFor('all');
      const coastal = a => /^(boundary\/administrative|place\/(city|town|village|hamlet|suburb|municipality|island))$/.test(a.kind || '') && gauges.some(g => km(a.lat, a.lon, g.lat, g.lon) < 50 * KM_PER_MI);
      const alts = (v.alternatives || []).filter(coastal);
      if (alts.length) { out.alternatives = alts.map(a => ({ label: a.label, region: a.region, country: a.country, lat: a.lat, lon: a.lon })); if (!qualified) out.ambiguous = true; }
      return out;
    } },
  { name: 'find_stations', description: 'Tide gauges within a radius of a point, worldwide, nearest first, with great-circle distance in miles. Each result has an id, provider (noaa/psmsl/uhslc), country and record years. In the US prefer NOAA gauges. If none is in range, returns the nearest one outside it.',
    inputSchema: { type: 'object', properties: { lat: { type: 'number' }, lon: { type: 'number' }, radius_miles: { type: 'number', default: 50 }, source: SOURCE_ENUM }, required: ['lat', 'lon'] },
    async run({ lat, lon, radius_miles = 50, source = 'auto' }) {
      const all = (await stationsFor(source)).map(s => ({ ...s, distance_mi: round(km(lat, lon, s.lat, s.lon) / KM_PER_MI) })).sort((a, b) => a.distance_mi - b.distance_mi);
      let inside = all.filter(s => s.distance_mi <= radius_miles);
      if (source === 'auto') {
        // The same physical gauge often appears in two or three catalogues; note the duplicates.
        const keep = [];
        for (const s of inside) {
          const twin = keep.find(k => k.source !== s.source && km(k.lat, k.lon, s.lat, s.lon) < 3);
          if (twin) (twin.same_gauge_in = twin.same_gauge_in || []).push(s.id); else keep.push(s);
        }
        inside = keep;
      }
      const tidy = s => Object.fromEntries(Object.entries(s).filter(([k, v]) => v !== undefined && k !== 'iso3'));
      return { radius_miles, providers_searched: source === 'auto' ? 'noaa, psmsl, uhslc' : source, station_list_sources: [NOAA_SRC, PSMSL_SRC, UHSLC_SRC].filter(Boolean),
        stations: inside.slice(0, 15).map(tidy), ...(inside.length ? {} : { nearest_outside_radius: all[0] && tidy(all[0]) }) };
    } },
  { name: 'list_stations', description: 'List tide gauges in a US state (two-letter code, NOAA gauges) or in a country (name or ISO3 code, e.g. "Japan" or "JPN"; PSMSL and UHSLC gauges, plus NOAA for the US).',
    inputSchema: { type: 'object', properties: { state: { type: 'string', description: 'US state or territory, e.g. NC' }, country: { type: 'string', description: 'country name or ISO3 code' }, source: SOURCE_ENUM } },
    async run({ state, country, source = 'auto' }) {
      if (state && !country) { const a = String(state).toUpperCase(); return { state: a, stations: (await noaaStations()).filter(s => s.state === a) }; }
      if (!country) throw new Error('give a US state or a country');
      const q = String(country).trim(), Q = q.toUpperCase();
      const alias = { US: 'USA', 'UNITED STATES OF AMERICA': 'USA', AMERICA: 'USA', UK: 'GBR', BRITAIN: 'GBR', ENGLAND: 'GBR', SCOTLAND: 'GBR', WALES: 'GBR', HOLLAND: 'NLD', RUSSIA: 'RUS', 'SOUTH KOREA': 'KOR', KOREA: 'KOR', 'NORTH KOREA': 'PRK', VIETNAM: 'VNM', TURKEY: 'TUR', IRAN: 'IRN', TANZANIA: 'TZA', VENEZUELA: 'VEN', TAIWAN: 'TWN' }[Q];
      const match = s => s.iso3 === (alias || Q) || (!alias && Q.length > 3 && s.country.toUpperCase().includes(Q));
      let list = (await stationsFor(source)).filter(match);
      if (source === 'auto' && (alias || Q) !== 'USA') list = list.filter(s => s.source !== 'noaa');
      list.sort((a, b) => a.name.localeCompare(b.name));
      return { country: list[0] ? list[0].country : q, count: list.length, stations: list.slice(0, 250).map(s => ({ id: s.id, name: s.name, source: s.source, lat: s.lat, lon: s.lon, record: s.record || (s.source === 'noaa' ? 'see NOAA' : undefined) })), ...(list.length > 250 ? { note: 'first 250 shown' } : {}) };
    } },
  { name: 'get_monthly_mean', description: 'Download monthly mean sea level (meters) for any gauge (NOAA, PSMSL or UHSLC) and year range. Saves a CSV in data/ that you can analyze with your own code, and returns its path, coverage and datum.',
    inputSchema: { type: 'object', properties: { station_id: { type: 'string', description: ID_HELP }, start_year: { type: 'integer' }, end_year: { type: 'integer' } }, required: ['station_id', 'start_year', 'end_year'] },
    async run({ station_id, start_year, end_year }) {
      const { rows, source, datum } = await monthlyMean(station_id, start_year, end_year);
      const good = rows.filter(r => r[2] != null).length, req = 12 * (end_year - start_year + 1), [ya, yb] = span(rows);
      return { station_id: parseId(station_id).id, start_year: ya, end_year: yb, ...periodNote(rows, start_year, end_year), csv: writeCSV(parseId(station_id).id, start_year, end_year, rows), months_with_data: good, months_requested: req, coverage_pct: Math.round(100 * good / req), datum, source, columns: 'year,month,msl_m' };
    } },
  { name: 'compute_trend', description: 'Linear sea-level trend for any gauge and period: removes the mean seasonal cycle, fits OLS, and returns mm/yr with a 95% CI corrected for lag-1 autocorrelation, plus annual anomalies and record months.',
    inputSchema: { type: 'object', properties: { station_id: { type: 'string', description: ID_HELP }, start_year: { type: 'integer' }, end_year: { type: 'integer' } }, required: ['station_id', 'start_year', 'end_year'] },
    async run({ station_id, start_year, end_year }) {
      const { rows, source, datum } = await monthlyMean(station_id, start_year, end_year);
      const A = analyze(rows), st = await stationInfo(station_id), [ya, yb] = span(rows);
      return { station_id: parseId(station_id).id, name: st ? label(st) : station_id, provider: PROVIDER[parseId(station_id).src], period: `${ya}-${yb}`,
        ...periodNote(rows, start_year, end_year), months_used: A.n, months_requested: 12 * (end_year - start_year + 1),
        trend_mm_per_yr: round(A.trend), ci95_mm_per_yr: round(A.ci95), lag1_autocorrelation: round(A.r1, 2),
        highest_month: `${A.top.y}-${String(A.top.m).padStart(2, '0')} (${round(A.top.v, 3)} m)`, lowest_month: `${A.low.y}-${String(A.low.m).padStart(2, '0')} (${round(A.low.v, 3)} m)`,
        datum, annual_anomalies_mm: A.annual, source };
    } },
  { name: 'get_long_term_trend', description: "Long-term relative sea-level trend for a gauge over its whole record (mm/yr with 95% CI). NOAA gauges: NOAA's published trend. PSMSL/UHSLC gauges: fitted here to the full record. Use to put short-window trends in context.",
    inputSchema: { type: 'object', properties: { station_id: { type: 'string', description: ID_HELP } }, required: ['station_id'] },
    async run({ station_id }) {
      const { v, source } = await longTerm(station_id);
      if (!v) return { station_id, error: 'no long-term trend is published for this gauge (record too short). Try the PSMSL id of the same gauge (find_stations lists it under same_gauge_in).' };
      return { station_id: parseId(station_id).id, long_term_trend_mm_per_yr: v.trend, ci95_mm_per_yr: v.ci95, record: `${v.start}-${v.end}`, ...(v.end - v.start < 30 ? { caution: 'record shorter than 30 years' } : {}), source };
    } },
  { name: 'get_water_levels', description: 'Hourly water level for a NOAA or UHSLC gauge between two dates (max 31 days), with the tide and the surge (observed minus tide). NOAA: official predictions, meters above MLLW. UHSLC (worldwide): tide fitted here, levels relative to the local mean, surge approximate. PSMSL has monthly data only. Saves a CSV. Use for storms and flooding.',
    inputSchema: { type: 'object', properties: { station_id: { type: 'string', description: 'NOAA id or uhslc:<n>' }, begin_date: { type: 'string', description: 'YYYYMMDD' }, end_date: { type: 'string', description: 'YYYYMMDD' } }, required: ['station_id', 'begin_date', 'end_date'] },
    async run({ station_id, begin_date, end_date }) {
      const p = parseId(station_id);
      if (p.src === 'psmsl') throw new Error('PSMSL has monthly means only. Use find_stations with source "uhslc" (worldwide hourly) or a NOAA gauge (US).');
      if ((Date.parse(ymd(end_date)) - Date.parse(ymd(begin_date))) / 864e5 > 31) throw new Error('window longer than 31 days');
      const { rows, source, datum, tide } = p.src === 'noaa' ? await noaaHourly(p.key, begin_date, end_date) : await uhslcHourly(p.key, begin_date, end_date);
      const f = path.join(DATA, `water_levels_${safe(p.id)}_${begin_date}_${end_date}.csv`);
      fs.writeFileSync(f, 'time_gmt,observed_m,predicted_m,surge_m\n' + rows.map(x => `${x[0]},${x[1] ?? ''},${x[2] ?? ''},${x[1] != null && x[2] != null ? round(x[1] - x[2], 3) : ''}`).join('\n') + '\n');
      const obs = rows.filter(x => x[1] != null), sur = obs.filter(x => x[2] != null).map(x => ({ t: x[0], s: x[1] - x[2] }));
      const pk = [...obs].sort((a, b) => b[1] - a[1])[0], ps = sur.sort((a, b) => b.s - a.s)[0];
      return { station_id: p.id, csv: path.relative(ROOT, f), hours: rows.length, datum, tide, peak_observed: pk ? { time_gmt: pk[0], meters: pk[1] } : null, peak_surge: ps ? { time_gmt: ps.t, meters: round(ps.s, 2) } : null, source };
    } },
  { name: 'plot_sea_level', description: 'Plot seasonal-anomaly time series (12-month running mean) and linear trends for 1-4 gauges (any provider, can be mixed) over a period. Writes an SVG to outputs/ and returns its path.',
    inputSchema: { type: 'object', properties: { station_ids: { type: 'array', items: { type: 'string' }, maxItems: 4 }, start_year: { type: 'integer' }, end_year: { type: 'integer' }, title: { type: 'string' }, filename: { type: 'string', description: 'optional, e.g. nc_compare.svg' } }, required: ['station_ids', 'start_year', 'end_year'] },
    async run({ station_ids, start_year, end_year, title, filename }) {
      const series = [], providers = new Set();
      for (const id of station_ids.slice(0, 4)) {
        const { rows } = await monthlyMean(id, start_year, end_year); const st = await stationInfo(id);
        providers.add({ noaa: 'NOAA CO-OPS', psmsl: 'PSMSL', uhslc: 'UHSLC' }[parseId(id).src]);
        series.push({ label: st ? st.name.split(',')[0] : id, A: analyze(rows) });
      }
      const name = (filename || `sea_level_${station_ids.map(safe).join('_')}_${start_year}_${end_year}.svg`).replace(/[^\w.-]/g, '_');
      const f = path.join(OUT, name.endsWith('.svg') ? name : name + '.svg');
      fs.writeFileSync(f, svgChart(series, title || `Sea level ${start_year}–${end_year}`, [...providers].join(', ') + ' monthly mean sea level'));
      return { file: path.relative(ROOT, f), absolute_path: f, series: series.map(s => ({ label: s.label, trend_mm_per_yr: round(s.A.trend), ci95: round(s.A.ci95) })) };
    } },
  { name: 'project_sea_level', description: 'Near-future outlook (1-30 years) for a gauge: extrapolates the recent linear rate (default last 30 years) with a range for the trend and for a single year, compares the full-record rate and a fit with acceleration, adds NOAA 2022 official scenarios for US gauges, and writes an outlook plot. A statistical outlook, not a physical projection.',
    inputSchema: { type: 'object', properties: { station_id: { type: 'string', description: ID_HELP }, years_ahead: { type: 'integer', default: 10, description: '1-30 years past the last complete year of data' }, window_years: { type: 'integer', default: 30, description: 'years used for the recent rate (15-60)' } }, required: ['station_id'] },
    run: outlook },
];

/* ---------------------------------------------------------------- MCP stdio loop */
const send = m => process.stdout.write(JSON.stringify(m) + '\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async line => {
  if (!line.trim()) return;
  let msg; try { msg = JSON.parse(line); } catch { return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }); }
  const { id, method, params = {} } = msg;
  if (id === undefined) return; // notifications (e.g. notifications/initialized)
  try {
    if (method === 'initialize') return send({ jsonrpc: '2.0', id, result: { protocolVersion: params.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'noaa-tides', version: '1.1.0' }, instructions: 'Tide-gauge sea-level data for the US (NOAA) and the world (PSMSL, UHSLC): find gauges, download monthly means and hourly water levels, compute trends, give near-future outlooks, and plot. Data is cached for 10 days.' } });
    if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
    if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) } });
    if (method === 'tools/call') {
      const tool = TOOLS.find(t => t.name === params.name);
      if (!tool) return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'unknown tool ' + params.name }], isError: true } });
      log('call', params.name, JSON.stringify(params.arguments || {}));
      try { const out = await tool.run(params.arguments || {}); return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(out, null, 1) }] } }); }
      catch (e) { return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'Error: ' + e.message }], isError: true } }); }
    }
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found: ' + method } });
  } catch (e) { send({ jsonrpc: '2.0', id, error: { code: -32603, message: e.message } }); }
});
log('ready; data in', DATA);
