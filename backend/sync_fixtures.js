/**
 * Panathinaikos News — Flashscore Fixtures & Results Sync
 *
 * Parses `cjs.initialFeeds["fixtures"]` and `cjs.initialFeeds["results"]`
 * directly from Flashscore Greece HTML (no headless browser required),
 * preserves the site's existing competition names, deduplicates against
 * existing Supabase `fixtures` rows, and updates shifted dates/times.
 *
 * Usage:
 *   node backend/sync_fixtures.js                      # dry-run preview (safe)
 *   node backend/sync_fixtures.js --apply              # insert/update upcoming fixtures
 *   node backend/sync_fixtures.js --apply --results    # also backfill missing scores
 *   node backend/sync_fixtures.js --apply --current    # also advance is_current flag
 */

'use strict';

const axios = require('axios');
const { createClient } = require('@supabase/supabase-js');
require('dotenv').config();

const SOURCES = [
    {
        category: 'football',
        sport_name: 'Ποδόσφαιρο',
        url: 'https://www.flashscore.gr/team/panathinaikos/SENMmweG/fixtures/',
    },
    {
        category: 'basketball',
        sport_name: 'Μπάσκετ',
        url: 'https://www.flashscore.gr/team/panathinaikos/bqRyXX9C/fixtures/',
    },
    {
        category: 'amateur',
        sport_name: 'Βόλεϊ Ανδρών',
        url: 'https://www.flashscore.gr/team/panathinaikos/d0FeiWQ6/fixtures/',
    },
];

// Keep exact competition names as currently stored in the site's DB
const COMPETITION_MAP = [
    { match: (zl, zk) => zl.includes('/volleyball/greece/volley-league/') || zk.includes('Volley League'), name: 'Volley League' },
    { match: (zl, zk) => zl.includes('/volleyball/europe/champions-league/') || (zl.includes('/volleyball/') && zk.includes('Τσάμπιονς Λιγκ')), name: 'Champions League' },
    { match: (zl, zk) => zl.includes('/volleyball/greece/league-cup/') || zk.includes('Λιγκ Καπ'), name: 'League Cup' },
    { match: (zl, zk) => zl.includes('/volleyball/greece/super-cup/'), name: 'Σούπερ Καπ' },
    { match: (zl, zk) => zl.includes('/volleyball/greece/greek-cup/'), name: 'Κύπελο Ελλάδας' },
    { match: (zl, zk) => zl.includes('/volleyball/europe/cev-cup/') || zk.includes('CEV'), name: 'CEV Cup' },
    { match: (zl, zk) => zl.includes('/football/greece/super-league/') || zk.includes('Super League'), name: 'Super League' },
    { match: (zl, zk) => zl.includes('/football/greece/greek-cup/') || zk.includes('Κύπελλο Ελλάδας'), name: 'Κύπελο Ελλάδας' },
    { match: (zl, zk) => zl.includes('/conference-league/') || zk.includes('Conference League'), name: 'Conference League' },
    { match: (zl, zk) => zl.includes('/europa-league/') || zk.includes('Europa League'), name: 'Europa League' },
    { match: (zl, zk) => zl.includes('/champions-league/') || zk.includes('Champions League'), name: 'Champions League' },
    { match: (zl, zk) => zl.includes('/basketball/europe/euroleague/') || zk.includes('Ευρωλίγκα') || zk.toLowerCase().includes('euroleague'), name: 'EuroLeague' },
    { match: (zl, zk) => zl.includes('/basketball/greece/basket-league/') || zk.includes('GBL') || zk.includes('Basket League'), name: 'GBL' },
    { match: (zl, zk) => zl.includes('/basketball/greece/super-cup/') || zk.includes('Σούπερ Καπ'), name: 'Σούπερ Καπ' },
    { match: (zl, zk) => zl.includes('/club-friendly/') || zk.includes('Φιλικά'), name: 'Φιλικά Συλλόγων' },
];

// Map Flashscore team names to existing DB naming conventions
const TEAM_NAME_MAP = {
    'AEK': 'ΑΕΚ', // Latin -> Greek
    'Ζαλγκίρις Κάουνας': 'Ζάλγκιρις Κάουνας',
    'Α.Σ. Καρδίτσας': 'Καρδίτσα',
    'Βίκος Falcons': 'Βίκος Ιωαννίνων',
    'Ντουμπάι (Neutral)': 'Ντουμπάι',
    'ΑΡΗΣ': 'Άρης',
    'Μακάμπι': 'Μακάμπι Τελ Αβίβ',
    'Προμηθέας': 'Προμηθέας Πατρών',
    'Εφές': 'Αναντολού Εφές',
    'Dubai': 'Ντουμπάι',
    'Αρμάνι Μιλάνο': 'Μιλάνο',
    'Κολοσσός': 'Κολοσσός Ρόδου',
    'Ζαλγκίρις': 'Ζάλγκιρις Κάουνας',
    'Βιλερμπάν': 'Βιλλερμπάν',
    // Men's Volleyball
    'ΑΟ Φλοίσβος Παλαιού Φαλήρου': 'Φλοίσβος',
    'ΑΟΝΣ Μίλων': 'Μίλων',
    'Βερολίνο': 'Berlin Recycling Volleys',
    'Λιουμπλιάνα': 'ACH Ljubljana',
};

function mapCompetition(comp) {
    const zl = (comp?.ZL || '').toLowerCase();
    const zk = comp?.ZK || comp?.ZA || '';
    for (const rule of COMPETITION_MAP) {
        if (rule.match(zl, zk)) return rule.name;
    }
    return zk || 'Αγώνας';
}

function normalizeTeamDisplay(name) {
    const trimmed = String(name || '').trim();
    return TEAM_NAME_MAP[trimmed] || trimmed;
}

// Aggressive key for duplicate detection across Greek/Latin/accents/suffixes
function teamKey(name) {
    let s = normalizeTeamDisplay(name).toLowerCase();
    // Replace common Latin lookalikes with Greek equivalents
    s = s.replace(/a/g, 'α').replace(/e/g, 'ε').replace(/k/g, 'κ').replace(/o/g, 'ο').replace(/p/g, 'ρ');
    // Remove "(neutral)" and parenthetical notes
    s = s.replace(/\([^)]*\)/g, '');
    // Strip Greek accents / diacritics
    s = s.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    // Remove punctuation and whitespace
    s = s.replace(/[\s.\-_]/g, '');
    // Collapse double lambda (Βιλερμπάν vs Βιλλερμπάν)
    s = s.replace(/λλ/g, 'λ');
    return s;
}

function formatAthens(isoStr) {
    return new Date(isoStr).toLocaleString('el-GR', {
        timeZone: 'Europe/Athens',
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
    });
}

function extractFeed(html, feedName) {
    const marker = `cjs.initialFeeds["${feedName}"]`;
    const idx = html.indexOf(marker);
    if (idx === -1) return null;
    const dataStart = html.indexOf('data: `', idx);
    if (dataStart === -1) return null;
    const contentStart = dataStart + 7;
    const contentEnd = html.indexOf('`', contentStart);
    if (contentEnd === -1) return null;
    return html.slice(contentStart, contentEnd);
}

function parseFeed(raw, source) {
    if (!raw) return [];
    const tokens = raw.split('~');
    let currentComp = null;
    const matches = [];

    for (const token of tokens) {
        if (!token) continue;
        const fields = {};
        for (const part of token.split('¬')) {
            const sep = part.indexOf('÷');
            if (sep > 0) {
                fields[part.slice(0, sep)] = part.slice(sep + 1);
            }
        }

        if (fields.ZA) {
            currentComp = {
                ZA: fields.ZA,
                ZK: fields.ZK,
                ZL: fields.ZL,
            };
        } else if (fields.AA && fields.AD) {
            const ts = Number(fields.AD);
            if (!Number.isFinite(ts) || ts <= 0) continue;

            const homeRaw = fields.AE || fields.CX || '';
            const awayRaw = fields.AF || fields.FK || '';
            const homeScore = fields.AG !== undefined && fields.AG !== '' ? parseInt(fields.AG, 10) : null;
            const awayScore = fields.AH !== undefined && fields.AH !== '' ? parseInt(fields.AH, 10) : null;

            matches.push({
                external_id: fields.AA,
                category: source.category,
                sport_name: source.sport_name,
                competition: mapCompetition(currentComp),
                match_date: new Date(ts * 1000).toISOString(),
                ts_ms: ts * 1000,
                home_team_name: normalizeTeamDisplay(homeRaw),
                away_team_name: normalizeTeamDisplay(awayRaw),
                home_score: Number.isNaN(homeScore) ? null : homeScore,
                away_score: Number.isNaN(awayScore) ? null : awayScore,
                status_code: fields.AB, // '1' = scheduled, '2' = live, '3' = finished
            });
        }
    }

    return matches;
}

async function fetchFlashscoreSource(source) {
    const res = await axios.get(source.url, {
        timeout: 25000,
        headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36',
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': 'el-GR,el;q=0.9,en-US;q=0.8,en;q=0.7',
        },
    });
    const html = res.data;
    const fixtures = parseFeed(extractFeed(html, 'fixtures'), source);
    const results = parseFeed(extractFeed(html, 'results'), source);
    return { fixtures, results };
}

function findMatchingDbRow(incoming, dbRows, maxDaysDiff = 4) {
    const inA = teamKey(incoming.home_team_name);
    const inB = teamKey(incoming.away_team_name);
    const maxDiffMs = maxDaysDiff * 24 * 60 * 60 * 1000;

    let best = null;
    let bestDiff = Infinity;

    for (const row of dbRows) {
        if (row.category !== incoming.category) continue;
        // For amateur sports, also require matching sport_name so Men's Volleyball never collides with other sections
        if (incoming.category === 'amateur' && row.sport_name && incoming.sport_name && row.sport_name !== incoming.sport_name) {
            continue;
        }
        const dbA = teamKey(row.home_team_name);
        const dbB = teamKey(row.away_team_name);
        const samePair = (inA === dbA && inB === dbB) || (inA === dbB && inB === dbA);
        if (!samePair) continue;

        const diff = Math.abs(new Date(row.match_date).getTime() - incoming.ts_ms);
        if (diff <= maxDiffMs && diff < bestDiff) {
            best = row;
            bestDiff = diff;
        }
    }

    return best;
}

function buildPlan(incomingFixtures, incomingResults, dbRows, options) {
    const toInsert = [];
    const toUpdate = [];
    const unchanged = [];
    const scoreUpdates = [];

    for (const m of incomingFixtures) {
        const existing = findMatchingDbRow(m, dbRows);
        if (!existing) {
            toInsert.push({
                category: m.category,
                sport_name: m.sport_name,
                competition: m.competition,
                match_date: m.match_date,
                home_team_name: m.home_team_name,
                home_score: null,
                away_team_name: m.away_team_name,
                away_score: null,
                article_url: null,
                is_current: false,
            });
            continue;
        }

        const changes = {};
        const reasons = [];

        const oldMs = new Date(existing.match_date).getTime();
        if (Math.abs(oldMs - m.ts_ms) >= 60 * 1000) {
            changes.match_date = m.match_date;
            reasons.push(`date/time: ${formatAthens(existing.match_date)} -> ${formatAthens(m.match_date)}`);
        }

        // Detect reversed home/away (e.g. Dubai entered as away instead of home)
        const reversed =
            teamKey(existing.home_team_name) === teamKey(m.away_team_name) &&
            teamKey(existing.away_team_name) === teamKey(m.home_team_name);
        if (reversed) {
            changes.home_team_name = m.home_team_name;
            changes.away_team_name = m.away_team_name;
            reasons.push(`home/away: ${existing.home_team_name} - ${existing.away_team_name} -> ${m.home_team_name} - ${m.away_team_name}`);
        } else if (existing.home_team_name.includes('(Neutral)') || existing.away_team_name.includes('(Neutral)')) {
            changes.home_team_name = m.home_team_name;
            changes.away_team_name = m.away_team_name;
            reasons.push(`team name cleanup: ${existing.home_team_name} - ${existing.away_team_name} -> ${m.home_team_name} - ${m.away_team_name}`);
        }

        if (Object.keys(changes).length > 0) {
            toUpdate.push({ id: existing.id, existing, incoming: m, changes, reasons });
        } else {
            unchanged.push({ existing, incoming: m });
        }
    }

    if (options.syncResults) {
        for (const r of incomingResults) {
            if (r.status_code !== '3' || r.home_score === null || r.away_score === null) continue;
            const existing = findMatchingDbRow(r, dbRows);
            if (!existing) continue;
            if (existing.home_score === null || existing.away_score === null) {
                scoreUpdates.push({
                    id: existing.id,
                    existing,
                    home_score: r.home_score,
                    away_score: r.away_score,
                });
            }
        }
    }

    return { toInsert, toUpdate, unchanged, scoreUpdates };
}

async function run() {
    const args = new Set(process.argv.slice(2));
    const apply = args.has('--apply');
    const syncResults = args.has('--results');
    const syncCurrent = args.has('--current');

    const supabaseUrl = process.env.SUPABASE_URL;
    const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_KEY;
    if (!supabaseUrl || !supabaseKey) {
        throw new Error('Missing SUPABASE_URL or SUPABASE_KEY in environment');
    }

    const db = createClient(supabaseUrl, supabaseKey);

    console.log(`Mode: ${apply ? 'APPLY (writing to DB)' : 'DRY-RUN (preview only)'}`);
    console.log(`Options: results=${syncResults}, current=${syncCurrent}\n`);

    const allFixtures = [];
    const allResults = [];
    for (const src of SOURCES) {
        const { fixtures, results } = await fetchFlashscoreSource(src);
        console.log(`Fetched ${src.category}: ${fixtures.length} upcoming fixtures, ${results.length} recent results`);
        allFixtures.push(...fixtures);
        allResults.push(...results);
    }

    const { data: dbRows, error } = await db
        .from('fixtures')
        .select('*')
        .order('match_date', { ascending: true });
    if (error) throw error;
    console.log(`Loaded ${dbRows.length} existing rows from Supabase.\n`);

    const plan = buildPlan(allFixtures, allResults, dbRows, { syncResults });

    console.log(`=== INSERT (${plan.toInsert.length}) ===`);
    for (const row of plan.toInsert) {
        console.log(`  + [${row.category}] ${formatAthens(row.match_date)} | ${row.competition} | ${row.home_team_name} - ${row.away_team_name}`);
    }

    console.log(`\n=== UPDATE (${plan.toUpdate.length}) ===`);
    for (const item of plan.toUpdate) {
        console.log(`  ~ [${item.existing.category}] ${item.existing.id.slice(0, 8)} | ${item.incoming.competition} | ${item.incoming.home_team_name} - ${item.incoming.away_team_name}`);
        for (const r of item.reasons) console.log(`      ${r}`);
    }

    if (syncResults) {
        console.log(`\n=== SCORE BACKFILL (${plan.scoreUpdates.length}) ===`);
        for (const s of plan.scoreUpdates) {
            console.log(`  # ${s.id.slice(0, 8)} | ${formatAthens(s.existing.match_date)} | ${s.existing.home_team_name} ${s.home_score}-${s.away_score} ${s.existing.away_team_name}`);
        }
    }

    console.log(`\nUnchanged matched fixtures: ${plan.unchanged.length}`);

    if (!apply) {
        console.log('\nDry-run complete. Re-run with --apply to write changes.');
        return;
    }

    const nowIso = new Date().toISOString();

    if (plan.toInsert.length > 0) {
        const rowsWithTimestamps = plan.toInsert.map(r => ({
            ...r,
            created_at: nowIso,
            updated_at: nowIso,
        }));
        const { error: insErr } = await db.from('fixtures').insert(rowsWithTimestamps);
        if (insErr) throw insErr;
        console.log(`\nInserted ${plan.toInsert.length} fixture(s).`);
    }

    for (const item of plan.toUpdate) {
        const { error: updErr } = await db
            .from('fixtures')
            .update({ ...item.changes, updated_at: nowIso })
            .eq('id', item.id);
        if (updErr) throw updErr;
    }
    if (plan.toUpdate.length > 0) {
        console.log(`Updated ${plan.toUpdate.length} fixture(s).`);
    }

    for (const s of plan.scoreUpdates) {
        const { error: scErr } = await db
            .from('fixtures')
            .update({ home_score: s.home_score, away_score: s.away_score, updated_at: nowIso })
            .eq('id', s.id);
        if (scErr) throw scErr;
    }
    if (plan.scoreUpdates.length > 0) {
        console.log(`Backfilled ${plan.scoreUpdates.length} score(s).`);
    }

    if (syncCurrent) {
        const { data: refreshed, error: refErr } = await db
            .from('fixtures')
            .select('id, match_date, home_team_name, away_team_name, home_score, away_score, is_current, competition')
            .order('match_date', { ascending: true });
        if (refErr) throw refErr;

        const cutoffMs = Date.now() - 3 * 60 * 60 * 1000;
        const nextMatch = refreshed.find(
            m => m.home_score === null && m.away_score === null && new Date(m.match_date).getTime() >= cutoffMs
        );
        if (nextMatch) {
            const oldCurrentIds = refreshed.filter(m => m.is_current && m.id !== nextMatch.id).map(m => m.id);
            if (oldCurrentIds.length > 0) {
                const { error: clrErr } = await db
                    .from('fixtures')
                    .update({ is_current: false, updated_at: nowIso })
                    .in('id', oldCurrentIds);
                if (clrErr) throw clrErr;
            }
            if (!nextMatch.is_current) {
                const { error: setErr } = await db
                    .from('fixtures')
                    .update({ is_current: true, updated_at: nowIso })
                    .eq('id', nextMatch.id);
                if (setErr) throw setErr;
            }
            console.log(`Set current match -> ${formatAthens(nextMatch.match_date)} | ${nextMatch.competition} | ${nextMatch.home_team_name} - ${nextMatch.away_team_name}`);
        }
    }
}

run().catch(err => {
    console.error('SYNC ERROR:', err.message || err);
    process.exit(1);
});
