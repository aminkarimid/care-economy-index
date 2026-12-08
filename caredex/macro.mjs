// CareDex "The big picture" page (src/data/macroData.ts): parsers that rebuild each dataset from its primary source.
// The site file is written by scripts/build_macro_data.py in the CareDex app with Python's json.dumps(separators=(',', ':')),
// so the builders below reproduce that text exactly: integer counts stay integers and the values Python holds as floats
// (GDP, BLS series) keep a trailing ".0" when whole. Pure functions apart from blsSeries(), which calls the BLS API.
// Runs in Node 18+ and in a browser.

import { unzip } from './sources.mjs';

// Python float repr for the values these sources carry (short decimals): 10251 -> "10251.0", 10581.9 -> "10581.9".
const pyFloat = (x) => (Number.isInteger(x) ? x.toFixed(1) : String(x));
const kv = (k, v) => `"${k}":${v}`;
const str = (s) => JSON.stringify(s);

function csvRows(text) {
  const rows = [];
  let row = [], f = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(f); f = ''; }
    else if (c === '\n') { row.push(f); rows.push(row); row = []; f = ''; }
    else if (c !== '\r') f += c;
  }
  if (f !== '' || row.length) { row.push(f); rows.push(row); }
  return rows;
}
const num = (s) => Number(String(s).replace(/,/g, '').trim());

export async function sha256(buf) {
  const b = typeof buf === 'string' ? new TextEncoder().encode(buf) : buf;
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', b))].map(x => x.toString(16).padStart(2, '0')).join('');
}

// ---------- Census 2023 National Population Projections, main series (np2023_d1_mid.csv) ----------
// Returns { series, pyramid } as the exact JSON strings of MACRO_PROJ_SERIES and MACRO_PYRAMID.
export function censusProjections(csvText) {
  const rows = csvRows(csvText.replace(/^﻿/, '').trim());
  const h = rows[0];
  const iSex = h.indexOf('SEX'), iOr = h.indexOf('ORIGIN'), iRace = h.indexOf('RACE'), iYear = h.indexOf('YEAR');
  const iPop = Array.from({ length: 101 }, (_, a) => { const i = h.indexOf(`POP_${a}`); if (i < 0) throw new Error(`POP_${a} missing`); return i; });
  const proj = new Map();
  for (const r of rows.slice(1)) {
    if (r[iOr] !== '0' || r[iRace] !== '0') continue;
    proj.set(`${r[iSex]}|${r[iYear]}`, iPop.map(i => Number(r[i])));
  }
  const p = (sex, year) => { const v = proj.get(`${sex}|${year}`); if (!v) throw new Error(`no projection row SEX=${sex} YEAR=${year}`); return v; };
  const sum = (a, lo, hi) => a.slice(lo, hi).reduce((s, x) => s + x, 0);
  const series = [];
  for (let y = 2022; y <= 2060; y++) {
    const a = p(0, y);
    series.push(`{${[kv('year', y), kv('total', sum(a, 0, 101)), kv('a45_64', sum(a, 45, 65)), kv('a65plus', sum(a, 65, 101)), kv('a80plus', sum(a, 80, 101))].join(',')}}`);
  }
  const pyramid = [];
  for (const y of [2025, 2050]) {
    const m = p(1, y), f = p(2, y);
    for (let lo = 0; lo < 100; lo += 5) pyramid.push(`{${[kv('year', y), kv('age', str(`${lo}-${lo + 4}`)), kv('male', sum(m, lo, lo + 5)), kv('female', sum(f, lo, lo + 5))].join(',')}}`);
    pyramid.push(`{${[kv('year', y), kv('age', str('100+')), kv('male', m[100]), kv('female', f[100])].join(',')}}`);
  }
  return { series: `[${series.join(',')}]`, pyramid: `[${pyramid.join(',')}]` };
}

// ---------- Census Vintage 2025 state civilian population by age and sex (sc-est2025-agesex-civ.csv) ----------
// Exact JSON string of MACRO_STATE_PYRAMID: U.S. (fips 00) and 51 jurisdictions, 5-year groups to 80-84 and 85+.
export function censusStatePyramid(csvText, year = 2025) {
  const rows = csvRows(csvText.replace(/^﻿/, '').trim());
  const h = rows[0];
  const ix = (n) => { const i = h.indexOf(n); if (i < 0) throw new Error(`column ${n} missing`); return i; };
  const iSt = ix('STATE'), iName = ix('NAME'), iSex = ix('SEX'), iAge = ix('AGE'), iV = ix(`POPEST${year}_CIV`);
  const v = new Map(), names = new Map();
  for (const r of rows.slice(1)) {
    const age = Number(r[iAge]);
    if (age === 999) continue;
    const st = r[iSt].padStart(2, '0');
    names.set(st, r[iName]);
    const k = `${st}|${r[iSex]}`;
    if (!v.has(k)) v.set(k, new Array(86).fill(0));
    v.get(k)[age] = Number(r[iV]);
  }
  const out = [];
  for (const st of [...names.keys()].sort()) {
    const m = v.get(`${st}|1`), f = v.get(`${st}|2`);
    for (let lo = 0; lo <= 85; lo += 5) {
      const hi = lo < 85 ? lo + 4 : 85;
      const s = (a) => a.slice(lo, hi + 1).reduce((x, y) => x + y, 0);
      out.push(`{${[kv('fips', str(st)), kv('name', str(names.get(st))), kv('age', str(lo < 85 ? `${lo}-${hi}` : '85+')), kv('male', s(m)), kv('female', s(f))].join(',')}}`);
    }
  }
  return `[${out.join(',')}]`;
}

// ---------- CMS National Health Expenditure Accounts, 1960-2024 ----------
// typeZip: national-health-expenditures-type-service-source-funds-cy-1960-2024.zip (NHE2024.csv, millions)
// summaryZip: nhe-summary-including-share-gdp-cy-1960-2024.zip (NHE24_Summary.csv, GDP in billions)
// Exact JSON string of MACRO_SPENDING for 2000-2024.
export async function cmsSpending(typeZip, summaryZip, from = 2000, to = 2024) {
  const readCsv = async (buf, re) => { const z = await unzip(buf); const n = z.names.find(k => re.test(k)); if (!n) throw new Error(`no ${re} in zip`); return csvRows(new TextDecoder('latin1').decode(await z.get(n))); };
  const nhe = await readCsv(typeZip, /^NHE\d{4}\.csv$/i);
  const years = nhe[1].map(c => c.trim());
  const row = (rows, label, header) => {
    const r = rows.find(x => x[0] && x[0].trim() === label);
    if (!r) throw new Error(`missing row ${label}`);
    const o = {};
    header.forEach((y, i) => { if (i > 0 && /^\d+$/.test(y.trim()) && r[i] && r[i].trim()) o[Number(y)] = num(r[i]); });
    return o;
  };
  const hh = row(nhe, 'Total Home Health Care Expenditures', years);
  const hrpc = row(nhe, 'Total Other Health, Residential, and Personal Care Expenditures', years);
  const nurs = row(nhe, 'Total Nursing Care Facilities and Continuing Care Retirement Communities', years);
  const summ = await readCsv(summaryZip, /_Summary\.csv$/i);
  const sh = summ.find(r => r[0] && r[0].trim() === 'Expenditure Amount');
  if (!sh) throw new Error('no "Expenditure Amount" header row in the summary file');
  const gdp = row(summ.map(r => [r[0].replace(/ {2}/g, ' '), ...r.slice(1)]), 'Gross Domestic Product2 (Amount in Billions)', sh);
  const ival = (x) => (Number.isInteger(x) ? String(x) : String(x));
  const out = [];
  for (let y = from; y <= to; y++) {
    for (const [lab, s] of [['home health', hh], ['other HRPC', hrpc], ['nursing', nurs], ['GDP', gdp]]) if (s[y] === undefined) throw new Error(`${lab} has no ${y}`);
    out.push(`{${[kv('year', y), kv('homeHealth', ival(hh[y])), kv('otherHRPC', ival(hrpc[y])), kv('nursing', ival(nurs[y])), kv('gdp', pyFloat(gdp[y]))].join(',')}}`);
  }
  return `[${out.join(',')}]`;
}

// ---------- BLS public API (CES and JOLTS), monthly, seasonally adjusted ----------
export const CES_IDS = { CES6562160001: 'homeHealth', CES6562412001: 'elderlyDisab', CES0000000001: 'totalNonfarm' };
export const JOLTS_IDS = { JTS620000000000000QUR: 'healthSocial', JTS000000000000000QUR: 'totalNonfarm' };
export const BLS_API = 'https://api.bls.gov/publicAPI/v2/timeseries/data/';

// Returns { seriesID: { 'YYYY-MM': value } } for final (non-preliminary) months, Jan `from` to Dec of this year.
export async function blsSeries(ids, headers = {}, from = 2000, to = new Date().getUTCFullYear()) {
  const out = Object.fromEntries(ids.map(i => [i, {}]));
  for (let s = from; s <= to; s += 10) {
    const r = await fetch(BLS_API, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ seriesid: ids, startyear: String(s), endyear: String(Math.min(s + 9, to)) }) });
    if (!r.ok) throw new Error(`BLS API HTTP ${r.status}`);
    const j = await r.json();
    if (j.status !== 'REQUEST_SUCCEEDED') throw new Error(`BLS API: ${j.status} ${JSON.stringify(j.message)}`);
    for (const se of j.Results.series) for (const d of se.data) {
      if (!d.period.startsWith('M') || d.period === 'M13') continue;
      if ((d.footnotes || []).some(f => f && f.code === 'P')) continue;
      out[se.seriesID][`${d.year}-${d.period.slice(1)}`] = Number(d.value);
    }
  }
  return out;
}

// Compare the rebuilt BLS months with a site snapshot ({seriesIds, retrieved, rows}).
// Returns { diff: ['2025-04.homeHealth: 1766.9 -> 1767.2', ...], newMonths: n, lastSite, lastSource }.
export function blsCompare(snapshot, bls) {
  const map = snapshot.seriesIds;
  const diff = [];
  for (const row of snapshot.rows) for (const [id, key] of Object.entries(map)) {
    const now = bls[id][row.month];
    if (now === undefined) diff.push(`${row.month}.${key}: ${row[key]} -> missing at source`);
    else if (now !== row[key]) diff.push(`${row.month}.${key}: ${row[key]} -> ${now}`);
  }
  const common = Object.keys(map).map(id => new Set(Object.keys(bls[id])));
  const months = [...common[0]].filter(m => common.every(s => s.has(m))).sort();
  const lastSite = snapshot.rows[snapshot.rows.length - 1].month;
  const newer = months.filter(m => m > lastSite);
  return { diff, newMonths: newer.length, lastSite, lastSource: months[months.length - 1] };
}
