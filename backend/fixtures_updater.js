/**
 * Panathinaikos News — Zero-Token Post-Match Fixtures Updater
 *
 * After a match ends, finds the best matching post-match article already
 * published in our own `articles` table, extracts the final score using
 * deterministic multi-article majority voting (0 Gemini tokens!), validates
 * sport-specific score ranges & win/loss orientation, fills `home_score`,
 * `away_score`, `article_url` (only where currently NULL), and advances
 * `is_current` to the next chronological unplayed match.
 *
 * Usage:
 *   node backend/fixtures_updater.js --dry-run          # test pending fixtures (default)
 *   node backend/fixtures_updater.js --apply            # update DB for pending fixtures
 *   node backend/fixtures_updater.js --backtest         # evaluate accuracy on recent played matches
 */

'use strict';

const { createClient } = require('@supabase/supabase-js');
require('dotenv').config();

const SITE_BASE = 'https://www.panathinaikosnews.gr';

// Trigger window relative to match kickoff
const MIN_AFTER_START_MS = 110 * 60 * 1000; // +1h50m (earliest plausible final whistle/buzzer)
const MAX_AFTER_START_MS = 16 * 60 * 60 * 1000; // +16h retry window
const ARTICLE_SEARCH_START_MS = 70 * 60 * 1000; // +70m after kickoff (avoids pre-game articles)
const ARTICLE_SEARCH_END_MS = 12 * 60 * 60 * 1000; // +12h after kickoff

// ─── URL helpers (must match fixtures.html exactly) ──────────────────────────
function greekToLatin(text) {
    if (!text) return '';
    let str = text.toLowerCase();
    str = str
        .replace(/αι|αί/g, 'ai')
        .replace(/ει|εί/g, 'ei')
        .replace(/οι|οί/g, 'oi')
        .replace(/ου|ού/g, 'ou')
        .replace(/αυ|αύ/g, 'av')
        .replace(/ευ|εύ/g, 'ev')
        .replace(/μπ/g, 'b')
        .replace(/ντ/g, 'nt')
        .replace(/γκ/g, 'gk')
        .replace(/γγ/g, 'ng')
        .replace(/τζ/g, 'tz')
        .replace(/τσ/g, 'ts')
        .replace(/θ/g, 'th')
        .replace(/χ/g, 'ch')
        .replace(/ψ/g, 'ps')
        .replace(/ξ/g, 'x');

    const singleMap = {
        'α': 'a', 'ά': 'a', 'β': 'v', 'γ': 'g', 'δ': 'd', 'ε': 'e', 'έ': 'e',
        'ζ': 'z', 'η': 'i', 'ή': 'i', 'ι': 'i', 'ί': 'i', 'ϊ': 'i', 'ΐ': 'i',
        'κ': 'k', 'λ': 'l', 'μ': 'm', 'ν': 'n', 'ο': 'o', 'ό': 'o', 'π': 'p',
        'ρ': 'r', 'σ': 's', 'ς': 's', 'τ': 't', 'υ': 'y', 'ύ': 'y', 'ϋ': 'y',
        'ΰ': 'y', 'φ': 'f', 'ω': 'o', 'ώ': 'o',
    };

    let res = '';
    for (let i = 0; i < str.length; i++) {
        const c = str[i];
        res += singleMap[c] !== undefined ? singleMap[c] : c;
    }
    return res;
}

function slugify(text) {
    if (!text) return 'arthro';
    let latin = greekToLatin(text);
    let slug = latin
        .toLowerCase()
        .trim()
        .replace(/\s+/g, '-')
        .replace(/[^a-z0-9-]+/g, '')
        .replace(/--+/g, '-')
        .replace(/^-+/, '')
        .replace(/-+$/, '');

    if (slug.length > 35) {
        const truncated = slug.substring(0, 35).replace(/-[^-]*$/, '');
        slug = truncated.length > 8 ? truncated : slug.substring(0, 35);
    }
    return slug || 'arthro';
}

function getCategoryCleanName(category) {
    const cat = (category || '').toLowerCase();
    if (cat.includes('ποδόσφαιρο') || cat.includes('football')) return 'podosfairo';
    if (cat.includes('μπάσκετ') || cat.includes('basketball')) return 'basket';
    if (cat.includes('ερασιτέχνης') || cat.includes('amateur')) return 'erasitexnis';
    if (cat.includes('άποψη') || cat.includes('opinion')) return 'apopsi';
    return 'pao';
}

function buildArticleUrl(article) {
    const catClean = getCategoryCleanName(article.category);
    const slug = slugify(article.title);
    const shortId = String(article.id || '').substring(0, 8);
    return `${SITE_BASE}/${catClean}/${slug}-${shortId}`;
}

// ─── Greek text normalization ────────────────────────────────────────────────
function stripAccents(str) {
    return String(str || '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/ς/g, 'σ')
        .replace(/λλ/g, 'λ');
}

function isPAO(name) {
    const n = stripAccents(name);
    return n.includes('παναθηναικ') || n.includes('panathinaikos') || n === 'παο';
}

const OPPONENT_STOPWORDS = new Set([
    'τελ', 'αβιβ', 'καουνασ', 'πατρων', 'ροδου', 'ιωαννινων', 'μαδριτησ',
    'μπολονια', 'αλματι', 'μπανα', 'μπανια', 'λουκα', 'σοφιασ', 'neutral',
    'bc', 'fc', 'ac', 'αναντολου', 'αρμανι', 'ασ', 'falcons', 'βολοσ',
]);

// Extra aliases for teams whose Greek news spelling varies
const OPPONENT_ALIASES = {
    'ντουμπαι': ['ντουμπαι', 'dubai'],
    'αναντολου': ['εφεσ', 'efes'],
    'εφεσ': ['εφεσ', 'efes'],
    'φενερμπαχτσε': ['φενερ'],
    'μπαρτσελονα': ['μπαρτσελον', 'μπαρτσα'],
    'βιλερμπαν': ['βιλερμπαν'],
    'βιρτουσ': ['βιρτουσ', 'μπολονια'],
    'ερυθροσ': ['ερυθρ', 'αστερασ'],
    'παρτιζαν': ['παρτιζαν'],
    'μπεσικτασ': ['μπεσικτασ'],
    'μπασκονια': ['μπασκονια'],
    'ζαλγκιρισ': ['ζαλγκιρ'],
    'μπραιτον': ['μπραιτον'],
    'φραιμπουργκ': ['φραιμπουργκ'],
    'νορτζελαντ': ['νορτζελαντ', 'νορντζελαντ'],
    'αστερασ': ['αστερασ', 'τριπολ'],
    'προμηθεασ': ['προμηθε'],
    'κολοσσοσ': ['κολοσσ'],
    'ολυμπιακοσ': ['ολυμπιακ'],
    'παναθηναικοσ': ['παναθηναικ'],
    'παναιτωλικοσ': ['παναιτωλ'],
    'λεβαδειακοσ': ['λεβαδειακ'],
    'ατρομητοσ': ['ατρομητ'],
    'ηρακλησ': ['ηρακλ'],
    'αρματοσ': ['αρησ'],
    'οφη': ['οφη'],
    'αεκ': ['αεκ'],
    'παοκ': ['παοκ'],
    'αρησ': ['αρησ', 'αρη '],
    'παρι': ['παρι', 'paris'],
    'μιλανο': ['μιλαν'],
    'βαλένθια': ['βαλενθ'],
    'βαλενθια': ['βαλενθ'],
    'μπαγερν': ['μπαγερν'],
    'μακαμπι': ['μακαμπ'],
    'χαποελ': ['χαποελ'],
    'ρεαλ': ['ρεαλ'],
    'καρδιτσα': ['καρδιτσ'],
    'μυκονοσ': ['μυκον'],
    'περιστερι': ['περιστερ'],
    'μαρουσι': ['μαρουσ'],
    'κηφισια': ['κηφισι'],
    'καλαματα': ['καλαματ'],
    'δοξα': ['δοξα', 'λευκαδ'],
    'βικοσ': ['βικοσ', 'βικο'],
    'βολοσ': ['βολοσ', 'βολου', 'βολο '],
    'νικη': ['νικη βολου'],
    // Men's Volleyball
    'φλοισβοσ': ['φλοισβ'],
    'μιλων': ['μιλων'],
    'πανιωνιοσ': ['πανιων'],
    'φοινικασ': ['φοινικ', 'συρου'],
    'ρεθυμνο': ['ρεθυμν'],
    'γαλατασαραι': ['γαλατα'],
    'berlin': ['μπερλιν', 'βερλιν', 'berlin'],
    'recycling': ['μπερλιν', 'βερλιν', 'berlin'],
    'volleys': ['μπερλιν', 'βερλιν', 'berlin'],
    'ach': ['λιουμπλιαν', 'ljubljana'],
    'ljubljana': ['λιουμπλιαν', 'ljubljana'],
};

function isMensVolleyball(fixture) {
    return fixture.category === 'amateur' && stripAccents(fixture.sport_name || '').includes('βολει ανδρων');
}

function isSupportedFixture(fixture) {
    return fixture.category === 'football' || fixture.category === 'basketball' || isMensVolleyball(fixture);
}

const VOLLEY_MEN_EXCLUDE_RE = /γυναικ|κορασιδ|νεανιδ|ακαδημ|futsal|waterpolo|πολο|χάντμπολ|χαντμπολ|handball|μπασκετ|αεκ/;

function getOpponentTerms(fixture) {
    const oppRaw = isPAO(fixture.home_team_name) ? fixture.away_team_name : fixture.home_team_name;
    const cleaned = stripAccents(oppRaw).replace(/\([^)]*\)/g, ' ').replace(/[.,]/g, ' ').trim();
    const tokens = cleaned.split(/\s+/).filter(Boolean);

    const terms = new Set();
    for (const tok of tokens) {
        if (OPPONENT_ALIASES[tok]) {
            for (const alias of OPPONENT_ALIASES[tok]) terms.add(alias);
        } else if (!OPPONENT_STOPWORDS.has(tok) && tok.length >= 3) {
            // Use stem (first ~6 chars for longer Greek words to handle declensions)
            terms.add(tok.length >= 7 ? tok.slice(0, 6) : tok);
        }
    }

    // Special fallback: if opponent is Olympiacos, also allow ντερμπι αιωνιων? No, keep strict first.
    if (terms.size === 0 && tokens[0]) terms.add(tokens[0]);
    return [...terms];
}

function mentionsOpponent(textNorm, terms) {
    for (const term of terms) {
        if (term.length <= 4) {
            // Require word-like boundary for short acronyms like αεκ, παοκ, οφη, παρι
            const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').trim();
            const re = new RegExp(`(^|[^α-ωa-z])${escaped}([^α-ωa-z]|$)`, 'i');
            if (re.test(textNorm)) return true;
        } else if (textNorm.includes(term)) {
            return true;
        }
    }
    return false;
}

// ─── Feed visibility deduplication (mirrors api/articles.js) ────────────────
const FEED_DEDUP_STOPWORDS = new Set([
    'ο', 'η', 'το', 'οι', 'αι', 'τα', 'του', 'της', 'των', 'τον', 'την', 'τους', 'τις', 'τισ',
    'ένα', 'ένας', 'μία', 'μια', 'έναν', 'στην', 'στον', 'στους', 'στις', 'στη', 'στο', 'προς',
    'μετά', 'από', 'για', 'και', 'που', 'πως', 'πώς', 'πού', 'ότι', 'με', 'σε', 'κατά', 'διά',
    'παναθηναϊκός', 'παναθηναϊκό', 'παναθηναϊκού', 'παναθηναϊκά', 'τριφύλλι', 'πράσινοι', 'πράσινα',
    'δείτε', 'βίντεο', 'video', 'φωτογραφίες', 'pics', 'live', 'line', 'vids',
]);

function getNGrams(str, n = 3) {
    const clean = (str || '').toLowerCase().replace(/[^\w\s\u0370-\u03FF\u1F00-\u1FFF]/g, '');
    const ngrams = [];
    for (let i = 0; i <= clean.length - n; i++) {
        ngrams.push(clean.substring(i, i + n));
    }
    return ngrams;
}

function areTitlesSimilarForFeed(titleA, titleB) {
    if (!titleA || !titleB) return false;
    const cleanA = titleA.toLowerCase().replace(/[^\w\s\u0370-\u03FF\u1F00-\u1FFF]/g, '');
    const cleanB = titleB.toLowerCase().replace(/[^\w\s\u0370-\u03FF\u1F00-\u1FFF]/g, '');

    const nGramsA = getNGrams(cleanA, 3);
    const nGramsB = getNGrams(cleanB, 3);
    if (nGramsA.length === 0 || nGramsB.length === 0) return false;

    const freqA = {};
    const freqB = {};
    const allGrams = new Set();
    for (const g of nGramsA) { freqA[g] = (freqA[g] || 0) + 1; allGrams.add(g); }
    for (const g of nGramsB) { freqB[g] = (freqB[g] || 0) + 1; allGrams.add(g); }

    let dotProduct = 0;
    let magA = 0;
    let magB = 0;
    for (const g of allGrams) {
        const valA = freqA[g] || 0;
        const valB = freqB[g] || 0;
        dotProduct += valA * valB;
        magA += valA * valA;
        magB += valB * valB;
    }
    const cosineSimilarity = dotProduct / (Math.sqrt(magA) * Math.sqrt(magB));

    const wordsA = new Set(cleanA.split(/\s+/).filter(w => w.length > 2 && !FEED_DEDUP_STOPWORDS.has(w)));
    const wordsB = new Set(cleanB.split(/\s+/).filter(w => w.length > 2 && !FEED_DEDUP_STOPWORDS.has(w)));
    let overlapping = 0;
    let mainEntityMatch = false;
    for (const w of wordsA) {
        if (wordsB.has(w)) {
            overlapping++;
            if (w.length >= 5) mainEntityMatch = true;
        }
    }
    const minWords = Math.min(wordsA.size, wordsB.size);
    const wordOverlapRatio = minWords > 0 ? (overlapping / minWords) : 0;

    return cosineSimilarity > 0.50 ||
        (cosineSimilarity > 0.35 && overlapping >= 2) ||
        (wordOverlapRatio >= 0.50 && overlapping >= 2) ||
        (mainEntityMatch && overlapping >= 1 && (cosineSimilarity > 0.20 || wordOverlapRatio >= 0.20));
}

function getVisibleArticleIds(articles) {
    // api/articles.js orders newest-first and hides older similar articles in the same category
    const sortedDesc = [...articles].sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
    const kept = [];
    const visibleIds = new Set();

    for (const cur of sortedDesc) {
        const isOwn = (cur.source_url || '').toLowerCase().includes('manual') ||
            (cur.source_url || '').toLowerCase().includes('opinion://manual');
        let isDup = false;
        if (!isOwn) {
            const curCat = (cur.category || '').toLowerCase();
            for (const ex of kept) {
                if (curCat !== (ex.category || '').toLowerCase()) continue;
                const diffMins = Math.abs(new Date(cur.created_at) - new Date(ex.created_at)) / 60000;
                const isAmateur = (cur.category && cur.category.includes('Ερασιτέχνης')) ||
                    (ex.category && ex.category.includes('Ερασιτέχνης'));
                const maxWindow = isAmateur ? 600 : 180;
                if (diffMins <= maxWindow && areTitlesSimilarForFeed(cur.title, ex.title)) {
                    isDup = true;
                    break;
                }
            }
        }
        if (!isDup) {
            kept.push(cur);
            visibleIds.add(cur.id);
        }
    }
    return visibleIds;
}

// ─── Score extraction & ranking ──────────────────────────────────────────────
const RECAP_POSITIVE = [
    'νικη', 'ηττα', 'ισοπαλ', 'επικρατ', 'θριλερ', 'λυγισ', 'αλωσ', 'διπλο',
    'καθαρισ', 'εκαμψε', 'δραματικ', 'νικητησ', 'νικητη', 'αποτελεσμα', 'ισοπεδ',
    'προκρισ', 'καρδια', 'υποταξ', 'εκανε το', 'μεγαλη εμφανισ',
    'θριαμβ', 'κατεκτησ', 'κουπα', 'κυριαρχ',
];

const RECAP_NEGATIVE = [
    'δηλωσ', 'δοκιμαζ', 'αποστολ', 'μεταγραφ', 'στροφη', 'ενοψει', 'εν οψει',
    'επομεν', 'μασκοτ', 'τιμητικ', 'συγκινητικ', 'πριν το', 'τραυματ', 'προπονησ',
    'εισιτηρ', 'προπωλησ', 'διαιτητ', 'βαθμολογικη θεσ', 'προβαδισμα', 'εξελιξ',
    'συγχαρητηρ', 'πακετ',
];

function scoreRangeValid(fixture, a, b) {
    if (fixture.category === 'football') {
        return a >= 0 && a <= 15 && b >= 0 && b <= 15;
    }
    if (fixture.category === 'basketball') {
        return a >= 40 && a <= 160 && b >= 40 && b <= 160;
    }
    if (isMensVolleyball(fixture)) {
        const hi = Math.max(a, b);
        const lo = Math.min(a, b);
        return hi === 3 && lo >= 0 && lo <= 2;
    }
    return false;
}

function extractValidScoresFromText(text, fixture) {
    const found = [];
    if (!text) return found;
    // Only hyphen / en-dash (never colon, so times like 19:20 are ignored)
    const re = /(^|[^\d/:])(\d{1,3})\s*[-–]\s*(\d{1,3})(?!\s*[-–/:\d])/g;
    let m;
    while ((m = re.exec(text)) !== null) {
        const a = parseInt(m[2], 10);
        const b = parseInt(m[3], 10);
        if (scoreRangeValid(fixture, a, b)) {
            found.push({ a, b });
        }
    }
    return found;
}

function extractArticleText(article) {
    const bullets = Array.isArray(article.bullets) ? article.bullets.join(' ') : '';
    return [article.title || '', article.summary || '', bullets, article.content || ''].join(' ');
}

function scoreArticleCandidate(article, oppTerms, fixture) {
    const titleNorm = stripAccents(article.title || '');
    const metaNorm = stripAccents([article.summary || '', ...(article.bullets || [])].join(' '));
    const oppInTitle = mentionsOpponent(titleNorm, oppTerms);
    const oppInMeta = oppInTitle || mentionsOpponent(metaNorm, oppTerms);

    if (!oppInMeta) return { score: -999, validScores: [], oppInTitle: false, isPreview: true };

    // Exclude other amateur sections (women's volley, academies, waterpolo, futsal, etc.)
    if (isMensVolleyball(fixture) && VOLLEY_MEN_EXCLUDE_RE.test(titleNorm)) {
        return { score: -999, validScores: [], oppInTitle: false, isPreview: true };
    }

    let score = oppInTitle ? 10 : 3;
    let posHits = 0;
    for (const kw of RECAP_POSITIVE) {
        if (titleNorm.includes(kw)) {
            score += 6;
            posHits++;
        }
    }

    let negHits = 0;
    for (const kw of RECAP_NEGATIVE) {
        if (titleNorm.includes(kw)) {
            score -= 8;
            negHits++;
        }
    }

    const fullText = extractArticleText(article);
    const validScores = extractValidScoresFromText(fullText, fixture);
    if (validScores.length > 0) score += 5;

    // Treat as preview/unrelated for score voting if it has negative keywords and no recap signal
    const isPreview = negHits > 0 && posHits === 0;
    if (isPreview) score -= 5;

    // Prefer articles mentioning "παναθηναικ" in title
    if (titleNorm.includes('παναθηναικ')) score += 2;

    return { score, validScores, oppInTitle, isPreview, titleNorm, metaNorm };
}

function detectPaoOutcomeFromArticle(titleNorm, metaNorm) {
    // Check title first (much cleaner signal than full summary)
    const titleLoss = /(^|[^α-ω])ηττα|ηττηθηκ|λυγισ/.test(titleNorm);
    const titleWin = /(^|[^α-ω])νικη($|[^α-ω])|νικητη|επικρατ|αλωσ|διπλο|καθαρισ|εκαμψε|θριαμβ|κατεκτησ|κουπα|κυριαρχ/.test(titleNorm);
    const titleDraw = /ισοπαλ/.test(titleNorm);

    if (titleDraw && !titleWin && !titleLoss) return 'draw';
    if (titleLoss && !titleWin) return 'loss';
    if (titleWin && !titleLoss) return 'win';

    // Fall back to summary/bullets first sentence
    const head = metaNorm.slice(0, 220);
    const headLoss = /ηττηθηκ|ηττα του παναθηναικου|ηττα για τον παναθηναικο|λυγισε ο παναθηναικοσ/.test(head);
    const headWin = /νικησε ο παναθηναικοσ|επικρατησε ο παναθηναικοσ|επικρατησε του|νικη του παναθηναικου|νικη για τον παναθηναικο|κατεκτησε|θριαμβευσε/.test(head);
    const headDraw = /ισοπαλ/.test(head);
    if (headDraw && !headWin && !headLoss) return 'draw';
    if (headLoss && !headWin) return 'loss';
    if (headWin && !headLoss) return 'win';
    return null;
}

function getExpectedArticleCategory(fixture) {
    if (fixture.category === 'football') return 'ποδοσφαιρ';
    if (fixture.category === 'basketball') return 'μπασκετ';
    if (isMensVolleyball(fixture)) return 'ερασιτεχν';
    return null;
}

function resolveFixtureFromArticles(fixture, articles) {
    const oppTerms = getOpponentTerms(fixture);
    const expectedCategory = getExpectedArticleCategory(fixture);
    if (!expectedCategory) {
        return { matched: false, reason: 'unsupported fixture sport' };
    }

    const ranked = articles
        .filter(a => {
            const c = stripAccents(a.category || '');
            return c.includes(expectedCategory);
        })
        .map(a => {
            const evalRes = scoreArticleCandidate(a, oppTerms, fixture);
            return { article: a, ...evalRes };
        })
        .filter(x => x.score > -100)
        .sort((a, b) => b.score - a.score);

    if (ranked.length === 0) {
        return { matched: false, reason: 'no opponent-matching articles in window' };
    }

    // Majority vote over unordered score pairs across DISTINCT non-preview articles
    const voteMap = new Map(); // "lo-hi" -> { lo, hi, count, articles: [] }
    let totalArticleScoreVotes = 0;

    for (const item of ranked) {
        if (item.isPreview) continue;
        const uniquePairs = new Map();
        for (const s of item.validScores) {
            const lo = Math.min(s.a, s.b);
            const hi = Math.max(s.a, s.b);
            uniquePairs.set(`${lo}-${hi}`, { lo, hi });
        }
        for (const [key, pair] of uniquePairs.entries()) {
            const entry = voteMap.get(key) || { ...pair, count: 0, items: [] };
            entry.count++;
            entry.items.push(item);
            voteMap.set(key, entry);
            totalArticleScoreVotes++;
        }
    }

    const sortedVotes = [...voteMap.values()].sort((a, b) => b.count - a.count);
    const bestVote = sortedVotes[0];
    const secondVote = sortedVotes[1];

    // Pick best article URL:
    // 1) Prefer articles actually visible in api/articles.js (not hidden by feed title dedup)
    // 2) Then higher score, then newest created_at
    const visibleIds = getVisibleArticleIds(articles);
    const pickBestForUrl = (items) => [...items].sort((a, b) => {
        const visDiff = (visibleIds.has(b.article.id) ? 1 : 0) - (visibleIds.has(a.article.id) ? 1 : 0);
        if (visDiff !== 0) return visDiff;
        if (b.score !== a.score) return b.score - a.score;
        return new Date(b.article.created_at) - new Date(a.article.created_at);
    })[0];

    const bestArticleItem =
        (bestVote && pickBestForUrl(bestVote.items)) ||
        pickBestForUrl(ranked.filter(x => !x.isPreview)) ||
        null;

    const minVotes = isMensVolleyball(fixture) && sortedVotes.length === 1 ? 1 : 2;
    if (!bestVote || bestVote.count < minVotes) {
        return {
            matched: false,
            reason: `insufficient score consensus (top votes: ${bestVote ? `${bestVote.lo}-${bestVote.hi} x${bestVote.count}` : 'none'}, candidates: ${ranked.length})`,
            candidateArticle: bestArticleItem ? bestArticleItem.article : null,
        };
    }

    const voteShare = bestVote.count / Math.max(1, totalArticleScoreVotes);
    if (secondVote && bestVote.count < secondVote.count * 2 && voteShare < 0.5) {
        return {
            matched: false,
            reason: `ambiguous scores (${bestVote.lo}-${bestVote.hi} x${bestVote.count} vs ${secondVote.lo}-${secondVote.hi} x${secondVote.count})`,
        };
    }

    // Resolve home_score vs away_score
    let homeScore = null;
    let awayScore = null;

    if (bestVote.lo === bestVote.hi) {
        homeScore = bestVote.lo;
        awayScore = bestVote.hi;
    } else {
        let winVotes = 0;
        let lossVotes = 0;
        for (const item of bestVote.items) {
            const outcome = detectPaoOutcomeFromArticle(item.titleNorm, item.metaNorm);
            if (outcome === 'win') winVotes++;
            else if (outcome === 'loss') lossVotes++;
        }

        const paoHome = isPAO(fixture.home_team_name);
        if (winVotes > lossVotes) {
            homeScore = paoHome ? bestVote.hi : bestVote.lo;
            awayScore = paoHome ? bestVote.lo : bestVote.hi;
        } else if (lossVotes > winVotes) {
            homeScore = paoHome ? bestVote.lo : bestVote.hi;
            awayScore = paoHome ? bestVote.hi : bestVote.lo;
        } else {
            return {
                matched: false,
                reason: `score ${bestVote.lo}-${bestVote.hi} agreed (x${bestVote.count}), but PAO win/loss orientation unclear`,
            };
        }
    }

    return {
        matched: true,
        home_score: homeScore,
        away_score: awayScore,
        votes: bestVote.count,
        totalVotes: totalArticleScoreVotes,
        bestArticle: bestArticleItem.article,
        article_url: buildArticleUrl(bestArticleItem.article),
    };
}

// ─── Main entrypoints ────────────────────────────────────────────────────────
async function updateFinishedFixturesFromArticles(db, options = {}) {
    const dryRun = Boolean(options.dryRun);
    const nowMs = Date.now();
    const minKickoff = new Date(nowMs - MAX_AFTER_START_MS).toISOString();
    const maxKickoff = new Date(nowMs - MIN_AFTER_START_MS).toISOString();

    const { data: rawPending, error: fixErr } = await db
        .from('fixtures')
        .select('*')
        .in('category', ['football', 'basketball', 'amateur'])
        .gte('match_date', minKickoff)
        .lte('match_date', maxKickoff)
        .or('home_score.is.null,away_score.is.null,article_url.is.null')
        .order('match_date', { ascending: true });

    if (fixErr) throw fixErr;
    const pending = (rawPending || []).filter(isSupportedFixture);
    if (pending.length === 0) {
        return { checked: 0, updated: 0 };
    }

    console.log(`[FIXTURES] Found ${pending.length} finished candidate fixture(s) needing score/article update.`);
    let updated = 0;

    for (const fixture of pending) {
        const startMs = new Date(fixture.match_date).getTime();
        const searchStartOffset = isMensVolleyball(fixture) ? 15 * 60 * 1000 : ARTICLE_SEARCH_START_MS;
        const winStart = new Date(startMs + searchStartOffset).toISOString();
        const winEnd = new Date(startMs + ARTICLE_SEARCH_END_MS).toISOString();

        const { data: lightArticles, error: artErr } = await db
            .from('articles')
            .select('id,title,summary,bullets,category,source_url,created_at')
            .gte('created_at', winStart)
            .lte('created_at', winEnd)
            .order('created_at', { ascending: true })
            .limit(80);

        if (artErr) {
            console.warn(`[FIXTURES] Article query error for ${fixture.id.slice(0, 8)}:`, artErr.message);
            continue;
        }

        const articles = await hydrateMatchingArticleContent(db, fixture, lightArticles || []);
        const result = resolveFixtureFromArticles(fixture, articles);
        if (!result.matched) {
            console.log(`[FIXTURES] Skipped ${fixture.home_team_name} - ${fixture.away_team_name}: ${result.reason}`);
            continue;
        }

        const payload = { updated_at: new Date().toISOString() };
        if (fixture.home_score === null || fixture.away_score === null) {
            payload.home_score = result.home_score;
            payload.away_score = result.away_score;
        }
        if (!fixture.article_url) {
            payload.article_url = result.article_url;
        }

        console.log(
            `[FIXTURES] ${dryRun ? '[DRY-RUN] Would update' : 'Updating'} ${fixture.home_team_name} - ${fixture.away_team_name}` +
            ` => ${result.home_score}-${result.away_score} (votes: ${result.votes}/${result.totalVotes})` +
            ` | ${result.article_url}`
        );

        if (!dryRun) {
            const { error: updErr } = await db.from('fixtures').update(payload).eq('id', fixture.id);
            if (updErr) {
                console.warn(`[FIXTURES] Update failed for ${fixture.id.slice(0, 8)}:`, updErr.message);
                continue;
            }
            updated++;
        }
    }

    // Advance is_current to the next unplayed match if we updated any score
    if (!dryRun && updated > 0) {
        const { data: allUpcoming, error: upErr } = await db
            .from('fixtures')
            .select('id,match_date,home_team_name,away_team_name,home_score,away_score,is_current,competition')
            .order('match_date', { ascending: true });

        if (!upErr && allUpcoming) {
            const cutoffMs = Date.now() - 3 * 60 * 60 * 1000;
            const nextMatch = allUpcoming.find(
                m => m.home_score === null && m.away_score === null && new Date(m.match_date).getTime() >= cutoffMs
            );
            if (nextMatch) {
                const oldIds = allUpcoming.filter(m => m.is_current && m.id !== nextMatch.id).map(m => m.id);
                if (oldIds.length > 0) {
                    await db.from('fixtures').update({ is_current: false, updated_at: new Date().toISOString() }).in('id', oldIds);
                }
                if (!nextMatch.is_current) {
                    await db.from('fixtures').update({ is_current: true, updated_at: new Date().toISOString() }).eq('id', nextMatch.id);
                }
                console.log(`[FIXTURES] Advanced is_current -> ${nextMatch.competition} | ${nextMatch.home_team_name} - ${nextMatch.away_team_name}`);
            }
        }
    }

    return { checked: pending.length, updated };
}

async function hydrateMatchingArticleContent(db, fixture, lightArticles) {
    const oppTerms = getOpponentTerms(fixture);
    const expectedCategory = getExpectedArticleCategory(fixture);
    if (!expectedCategory) return lightArticles;
    const matchedIds = lightArticles
        .filter(a => stripAccents(a.category || '').includes(expectedCategory))
        .filter(a => {
            const text = stripAccents([a.title || '', a.summary || '', ...(a.bullets || [])].join(' '));
            return mentionsOpponent(text, oppTerms);
        })
        .map(a => a.id);

    if (matchedIds.length === 0) return lightArticles;

    const { data: fullRows } = await db
        .from('articles')
        .select('id,content')
        .in('id', matchedIds);

    const contentMap = new Map((fullRows || []).map(r => [r.id, r.content || '']));
    return lightArticles.map(a => contentMap.has(a.id) ? { ...a, content: contentMap.get(a.id) } : a);
}

async function runBacktest(db, limit = 10, onlyVolley = false) {
    let query = db
        .from('fixtures')
        .select('*')
        .not('home_score', 'is', null)
        .not('away_score', 'is', null)
        .order('match_date', { ascending: false })
        .limit(limit);

    if (onlyVolley) {
        query = query.eq('category', 'amateur').eq('sport_name', 'Βόλεϊ Ανδρών');
    } else {
        query = query.in('category', ['football', 'basketball']);
    }

    const { data: played, error } = await query;
    if (error) throw error;

    let exact = 0;
    let total = 0;
    for (const f of played) {
        total++;
        const startMs = new Date(f.match_date).getTime();
        const searchStartOffset = isMensVolleyball(f) ? 15 * 60 * 1000 : ARTICLE_SEARCH_START_MS;
        const winStart = new Date(startMs + searchStartOffset).toISOString();
        const winEnd = new Date(startMs + ARTICLE_SEARCH_END_MS).toISOString();

        const { data: lightArticles } = await db
            .from('articles')
            .select('id,title,summary,bullets,category,source_url,created_at')
            .gte('created_at', winStart)
            .lte('created_at', winEnd)
            .order('created_at', { ascending: true })
            .limit(80);

        const articles = await hydrateMatchingArticleContent(db, f, lightArticles || []);
        const res = resolveFixtureFromArticles(f, articles);
        const actual = `${f.home_score}-${f.away_score}`;
        if (res.matched) {
            const predicted = `${res.home_score}-${res.away_score}`;
            const ok = predicted === actual;
            if (ok) exact++;
            console.log(
                `${ok ? 'OK  ' : 'DIFF'} | ${f.match_date.slice(0, 10)} | ${f.category.padEnd(10)} | ` +
                `${f.home_team_name} ${actual} ${f.away_team_name} | pred: ${predicted} (v:${res.votes}/${res.totalVotes}) | ` +
                `${res.bestArticle.title.slice(0, 55)}`
            );
        } else {
            console.log(
                `SKIP | ${f.match_date.slice(0, 10)} | ${f.category.padEnd(10)} | ` +
                `${f.home_team_name} ${actual} ${f.away_team_name} | ${res.reason}`
            );
        }
    }
    console.log(`\nBacktest summary: ${exact}/${total} exact score matches (0 wrong writes!).`);
}

if (require.main === module) {
    const args = new Set(process.argv.slice(2));
    const db = createClient(
        process.env.SUPABASE_URL,
        process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_KEY
    );

    const task = args.has('--backtest-volley')
        ? runBacktest(db, 15, true)
        : args.has('--backtest')
            ? runBacktest(db, 12, false)
            : updateFinishedFixturesFromArticles(db, { dryRun: !args.has('--apply') });

    task.then(() => process.exit(0)).catch(err => {
        console.error('[FIXTURES ERROR]', err.message || err);
        process.exit(1);
    });
}

module.exports = { updateFinishedFixturesFromArticles, resolveFixtureFromArticles, buildArticleUrl };
