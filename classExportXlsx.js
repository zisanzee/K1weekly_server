// classExportXlsx.js
// Builds the teacher-facing Excel workbook for one class.
//
// WHY THIS IS A SEPARATE MODULE
// server.js is already ~4000 lines. This file holds only the "shape the data and
// write a workbook" work so the route that serves it stays three lines long.
//
// WHAT THE WORKBOOK CONTAINS (four sheets, kept in sync with STUDENT DETAIL)
//   1. Class Summary — class identity, totals, per-game breakdown, export time.
//   2. Students      — one row per student, the same headline figures
//                      StudentDetail.jsx shows for that child.
//   3. Game detail   — long format, one row per student x game.
//   4. Weekly        — one row per student, the last 8 weeks of plays.
//
// WHY EVERY DATE IS A STRING, NOT AN EXCEL DATE CELL
// Excel date cells are stored as "wall clock" values with no timezone, so a date
// written from the server would be read wrong by anyone in a different timezone
// from the server. The caller sends its own UTC offset, we format the string in
// THAT offset, and the cell is unambiguous wherever the file is opened. The
// YYYY-MM-DD HH:mm layout also sorts correctly as plain text.
//
// STYLING
// This project uses the community build of SheetJS, which does not write font
// or fill styling, and silently drops `!freeze` panes (both are Pro features —
// verified against the installed 0.20.3 build). "Clean formatting" therefore
// comes from the things the community writer DOES honour: column widths, merged
// title rows, blank spacer rows, section headers, number formats and
// autofilters on the tabular sheets. Nothing here sets a property that would be
// thrown away, so the file on disk always matches this source.

const PlaySession = require('./models/PlaySession');
const Student = require('./models/Student');
const PlayerMerge = require('./models/PlayerMerge');
const ClassInfo = require('./models/ClassInfo');
const Teacher = require('./models/Teacher');

// xlsx is loaded on first use, not at require time. It costs ~145 ms to
// initialise, and this module is required by server.js at boot — paying that on
// every Render cold start for a route most teachers never touch would slow the
// app's first paint for no benefit.
let xlsxModule = null;
function getXLSX() {
  if (!xlsxModule) xlsxModule = require('xlsx');
  return xlsxModule;
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const WEEKS = 8;
const TOP_N = 3;
const NOT_DELETED = { deletedAt: null };

// ---------------------------------------------------------------------------
// Time helpers
// ---------------------------------------------------------------------------

// Most recent Friday 12:00, matching weekStartFridayNoon() in server.js and the
// frontend's NextGameTimer. Duplicated deliberately: this module must be usable
// (and testable) without server.js.
function weekStartFridayNoon(now = new Date()) {
  const d = new Date(now);
  const daysSinceFriday = (d.getDay() + 2) % 7; // Fri->0, Sat->1 ... Thu->6
  d.setDate(d.getDate() - daysSinceFriday);
  d.setHours(12, 0, 0, 0);
  if (d.getTime() > now.getTime()) d.setDate(d.getDate() - 7);
  return d;
}

function parseDate(value) {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

// Formats an instant in a fixed UTC offset. `offsetMinutes` is
// Date#getTimezoneOffset() from the caller: minutes to ADD to local time to get
// UTC, so local = UTC - offset.
function formatInOffset(date, offsetMinutes, withTime = true) {
  const d = parseDate(date);
  if (!d) return '';
  const offset = Number.isFinite(offsetMinutes) ? offsetMinutes : 0;
  const shifted = new Date(d.getTime() - offset * 60_000);
  const pad = (n) => String(n).padStart(2, '0');
  const ymd = `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(
    shifted.getUTCDate()
  )}`;
  if (!withTime) return ymd;
  return `${ymd} ${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}`;
}

// ---------------------------------------------------------------------------
// Identity helpers
// ---------------------------------------------------------------------------

// Resolves a name to its merge primary, following chains (a merge member can
// itself be the primary of an older merge). Mirrors resolveCanonicalName().
function buildNameResolver(merges) {
  const direct = new Map();
  for (const merge of merges) {
    const primary = (merge.primaryName || '').toString().trim();
    if (!primary) continue;
    for (const member of merge.members || []) {
      const m = (member || '').toString().trim();
      // Never let a later merge steal an existing primary key: the first row
      // that claimed a name is the one the history was retagged to.
      if (m && !direct.has(m)) direct.set(m, primary);
    }
  }

  return function resolve(name) {
    let current = (name || '').toString().trim();
    if (!current) return current;
    const seen = new Set();
    while (direct.has(current) && !seen.has(current)) {
      seen.add(current);
      current = direct.get(current);
    }
    return current;
  };
}

// ---------------------------------------------------------------------------
// Ranking helpers — ported from @/games/studentRankings so the workbook's
// "favourite / strongest / hardest" say exactly what the page says.
//
// The two invariants those functions exist to protect (neutral streak credit,
// outlier resistance) are preserved here verbatim. If the frontend rules change,
// this must change with them — the numbers are printed in a document a teacher
// may act on.
// ---------------------------------------------------------------------------

function percentileOf(value, all, higherIsBetter) {
  if (all.length <= 1) return 0.5;
  let below = 0;
  let equal = 0;
  for (const other of all) {
    if (other === value) equal += 1;
    else if (higherIsBetter ? other < value : other > value) below += 1;
  }
  return (below + (equal - 1) / 2) / (all.length - 1);
}

function medianOf(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function scoreGames(perGame) {
  const games = (perGame || []).filter((g) => g && g.game && (g.plays ?? 0) > 0);
  if (!games.length) return [];

  const mistakes = games.map((g) => g.avgMistakes ?? 0);
  const streaks = games.map((g) => g.avgStreak ?? 0);
  const streaksWithSignal = streaks.filter((s) => s > 0);
  const neutralStreak = streaksWithSignal.length ? medianOf(streaksWithSignal) : 0;

  return games.map((g) => {
    const avgMistakes = g.avgMistakes ?? 0;
    const avgStreak = g.avgStreak ?? 0;
    const hasStreak = avgStreak > 0;

    const mistakeScore = percentileOf(avgMistakes, mistakes, false);
    const streakBasis = hasStreak ? avgStreak : neutralStreak;
    const streakDistribution = streaksWithSignal.length
      ? [...streaksWithSignal, neutralStreak]
      : [neutralStreak];
    const streakScore = percentileOf(streakBasis, streakDistribution, true);

    return {
      ...g,
      plays: g.plays ?? 0,
      avgMistakes,
      avgStreak,
      hasStreak,
      streakScore,
      mastery: 0.5 * mistakeScore + 0.5 * streakScore,
    };
  });
}

function byAccuracyThenStreak(a, b) {
  const am = Math.round(a.avgMistakes * 100);
  const bm = Math.round(b.avgMistakes * 100);
  if (am !== bm) return am - bm;
  if (a.streakScore !== b.streakScore) return b.streakScore - a.streakScore;
  if (b.plays !== a.plays) return b.plays - a.plays;
  return String(a.game).localeCompare(String(b.game));
}

function rankByMastery(perGame) {
  return [...scoreGames(perGame)].sort(byAccuracyThenStreak);
}

function hardestCapacity(ranked, limit) {
  if (ranked.length >= limit * 2) return limit;
  return Math.max(1, Math.min(limit, Math.floor(ranked.length / 2)));
}

function hardestGames(perGame, limit = TOP_N) {
  const ranked = rankByMastery(perGame);
  if (!ranked.length) return [];

  const capacity = hardestCapacity(ranked, limit);
  const sortedMistakes = ranked.map((g) => g.avgMistakes).sort((a, b) => a - b);
  const medianKey = Math.round(medianOf(sortedMistakes) * 100);

  return ranked
    .filter((g) => g.avgStreak > 0) // zero-streak games are ignored, per rule
    .filter((g) => Math.round(g.avgMistakes * 100) >= medianKey)
    .slice(-capacity)
    .reverse();
}

function strongestGames(perGame, limit = TOP_N) {
  const ranked = rankByMastery(perGame);
  if (!ranked.length) return [];

  const hardest = hardestGames(perGame, limit);
  const claimedByHardest = new Set(hardest.map((g) => g.game));

  const sortedMistakes = ranked.map((g) => g.avgMistakes).sort((a, b) => a - b);
  let ceiling = Math.round(medianOf(sortedMistakes) * 100);
  if (hardest.length) {
    ceiling = Math.min(ceiling, Math.round(hardest[0].avgMistakes * 100));
  }

  return ranked
    .filter((g) => !claimedByHardest.has(g.game))
    .filter((g) => Math.round(g.avgMistakes * 100) <= ceiling)
    .slice(0, limit);
}

function favouriteGame(perGame) {
  const scored = scoreGames(perGame);
  if (!scored.length) return null;
  return [...scored].sort((a, b) => {
    if (b.plays !== a.plays) return b.plays - a.plays;
    const diff = b.mastery - a.mastery;
    if (diff !== 0) return diff;
    return String(a.game).localeCompare(String(b.game));
  })[0];
}

// Mirrors deriveHighlights() in StudentDetail.jsx: the week streak counts
// consecutive weeks with a play, and an empty current week starts counting from
// last week so a teacher checking on Friday afternoon doesn't see a reset.
function deriveHighlights(weeks) {
  if (!weeks || !weeks.length) return { delta: null, activeStreak: 0, activeWeeks: 0 };

  const found = weeks.findIndex((w) => w.current);
  const currentIdx = found === -1 ? weeks.length - 1 : found;
  const current = weeks[currentIdx];
  const previous = currentIdx > 0 ? weeks[currentIdx - 1] : null;

  let i = current.plays > 0 ? currentIdx : currentIdx - 1;
  let activeStreak = 0;
  while (i >= 0 && weeks[i].plays > 0) {
    activeStreak += 1;
    i -= 1;
  }

  return {
    delta: previous ? current.plays - previous.plays : null,
    activeStreak,
    activeWeeks: weeks.filter((w) => w.plays > 0).length,
  };
}

// ---------------------------------------------------------------------------
// Game labels
// ---------------------------------------------------------------------------
// The server has no game registry, so the caller sends its label map
// ({ game7: "🔢 Which Number?" }). Anything missing falls back to a readable
// form of the raw key, so a game added to the frontend today still exports a
// sensible name before the next server deploy.
function sanitizeLabel(value) {
  return (value || '')
    .toString()
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, 60);
}

// Emoji, variation selectors, zero-width joiners and keycaps. The registry
// labels game names as "🔢 Which Number?", which reads well on a webpage but is
// noise in a spreadsheet a teacher may print or paste into a report, so only
// the title survives.
//
// Unicode property escapes rather than a hand-picked range: they are script
// agnostic, so Arabic-Indic digits, accented Latin and CJK titles pass through
// untouched. Verified against "١٢٣ Arabic numerals", "Café numbers" and
// "Number Pop 1st place" — all unchanged.
const EMOJI_RE =
  /[\p{Extended_Pictographic}\uFE0F\u200D\u20E3]+|\p{Regional_Indicator}+/gu;

// Leaves an already-clean title alone, so this is safe to apply unconditionally.
function stripEmoji(value) {
  return (value || '')
    .toString()
    .replace(EMOJI_RE, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function makeGameLabeller(gameLabels) {
  const map = new Map();
  if (gameLabels && typeof gameLabels === 'object') {
    for (const [key, label] of Object.entries(gameLabels)) {
      const k = (key || '').toString().trim();
      const v = sanitizeLabel(stripEmoji(sanitizeLabel(label)));
      if (k && v) map.set(k, v);
    }
  }

  return function label(gameKey) {
    const key = (gameKey || '').toString().trim();
    if (!key) return 'Unknown game';
    if (map.has(key)) return map.get(key);
    const numeric = key.match(/\d+/);
    return numeric ? `Game ${numeric[0]}` : key;
  };
}

// ---------------------------------------------------------------------------
// Data gathering
// ---------------------------------------------------------------------------

// Loads everything the four sheets need in a bounded number of queries, then
// attributes sessions to identities in memory.
//
// Attribution order, matching every other read path in this codebase:
//   1. A session with a studentId that belongs to a live roster student -> that
//      student.
//   2. A session whose playerName resolves (through merges) to a name owned by a
//      live roster student -> that student.
//   3. Anything left becomes a "name only" (light) identity, unless it is the
//      shared 'Guest' bucket, which is reported as its own row because dropping
//      those plays would make the class totals disagree with the sheet.
async function gatherClassData(classId, { weekStart, gameLabels, merges }) {
  const [classInfo, teachers, roster, sessions, activeMerges] = await Promise.all([
    ClassInfo.findOne({ classId }).lean(),
    Teacher.find({ classId }).select('name code role active -_id').lean(),
    Student.find({ classId, ...NOT_DELETED })
      .select('studentId fullName nickname group code mergedInto -_id')
      .sort({ createdAt: 1 })
      .lean(),
    PlaySession.find({ classId, ...NOT_DELETED })
      .select(
        'playerName studentId game stars totalRounds peakStreak mistakes elapsedSeconds completedAt'
      )
      .lean(),
    merges || PlayerMerge.find({ classId, active: true }).lean(),
  ]);

  const resolveName = buildNameResolver(activeMerges);
  const labelFor = makeGameLabeller(gameLabels);

  // Live roster students: not deleted, not merged away.
  const liveStudents = roster.filter((s) => !s.mergedInto && !s.deletedAt);
  const studentByStudentId = new Map();
  const studentByName = new Map();
  for (const s of liveStudents) {
    const name = (s.nickname || s.fullName || '').toString().trim();
    const entry = {
      key: `s:${s.studentId}`,
      name: name || 'Unnamed student',
      kind: 'Rostered',
      group: (s.group || '').toString().trim(),
      code: s.code || '',
      studentId: s.studentId,
    };
    studentByStudentId.set(s.studentId, entry);
    if (name) studentByName.set(resolveName(name), entry);
  }

  // Merged-away roster rows: their studentId still appears on old sessions, so
  // map it forward to the primary rather than orphaning those plays.
  const mergedAwayById = new Map();
  for (const s of roster) {
    if (s.mergedInto) mergedAwayById.set(s.studentId, s.mergedInto);
  }

  // identityKey -> accumulator
  const identities = new Map();
  const ensure = (key, factory) => {
    if (!identities.has(key)) identities.set(key, { ...factory, plays: [] });
    return identities.get(key);
  };
  for (const entry of studentByStudentId.values()) {
    ensure(entry.key, {
      name: entry.name,
      kind: entry.kind,
      group: entry.group,
      code: entry.code,
      order: liveStudents.findIndex((s) => s.studentId === entry.studentId),
    });
  }

  for (const session of sessions) {
    const rawName = (session.playerName || 'Guest').toString().trim() || 'Guest';
    const canonicalName = resolveName(rawName);

    let target = null;
    if (session.studentId) {
      target = studentByStudentId.get(session.studentId) || null;
      // Follow a merged-away student forward (one hop is what the merge UI
      // allows; a chain of roster merges is not producible from the UI).
      if (!target && mergedAwayById.has(session.studentId)) {
        target = studentByStudentId.get(mergedAwayById.get(session.studentId)) || null;
      }
    }
    if (!target && studentByName.has(canonicalName)) {
      target = studentByName.get(canonicalName);
    }

    const key = target ? target.key : `n:${canonicalName.toLowerCase()}`;
    const identity = ensure(key, {
      name: target ? target.name : canonicalName,
      kind: target ? 'Rostered' : canonicalName === 'Guest' ? 'Unnamed (Guest)' : 'Name only',
      group: target ? target.group : '',
      code: target ? target.code : '',
      order: target ? roster.findIndex((s) => s.studentId === target.studentId) : 10_000,
    });

    identity.plays.push(session);
  }

  // Nothing played at all: keep the roster visible (they still count as
  // students, they just have no rows anywhere else).
  const ordered = [...identities.values()].sort(
    (a, b) => a.order - b.order || a.name.localeCompare(b.name)
  );

  return { classInfo, teachers, sessions, ordered, labelFor };
}

// Turns one identity's raw plays into the same figures StudentDetail renders.
function summarizeIdentity(identity, { weekStart, historyStart, labelFor }) {
  const plays = identity.plays || [];

  let firstPlayedAt = null;
  let lastPlayedAt = null;
  const gameSet = new Set();
  const perGameMap = new Map();
  const weeks = [];

  for (let i = 0; i < WEEKS; i += 1) {
    weeks.push({
      start: new Date(historyStart.getTime() + i * WEEK_MS),
      end: new Date(historyStart.getTime() + (i + 1) * WEEK_MS),
      plays: 0,
      games: new Set(),
      current: i === WEEKS - 1,
    });
  }

  for (const play of plays) {
    const completedAt = parseDate(play.completedAt);
    if (!completedAt) continue;

    if (!firstPlayedAt || completedAt < firstPlayedAt) firstPlayedAt = completedAt;
    if (!lastPlayedAt || completedAt > lastPlayedAt) lastPlayedAt = completedAt;
    gameSet.add(play.game);

    const key = play.game;
    if (!perGameMap.has(key)) {
      perGameMap.set(key, {
        game: key,
        plays: 0,
        mistakeSum: 0,
        streakSum: 0,
        bestStreak: 0,
        lastPlayedAt: null,
      });
    }
    const agg = perGameMap.get(key);
    agg.plays += 1;
    agg.mistakeSum += Number(play.mistakes) || 0;
    agg.streakSum += Number(play.peakStreak) || 0;
    agg.bestStreak = Math.max(agg.bestStreak, Number(play.peakStreak) || 0);
    if (!agg.lastPlayedAt || completedAt > agg.lastPlayedAt) agg.lastPlayedAt = completedAt;

    if (completedAt >= historyStart) {
      const idx = Math.floor((completedAt.getTime() - historyStart.getTime()) / WEEK_MS);
      if (idx >= 0 && idx < WEEKS) {
        weeks[idx].plays += 1;
        weeks[idx].games.add(play.game);
      }
    }
  }

  const perGame = [...perGameMap.values()]
    .map((g) => ({
      game: g.game,
      plays: g.plays,
      avgMistakes: g.plays ? g.mistakeSum / g.plays : 0,
      avgStreak: g.plays ? g.streakSum / g.plays : 0,
      bestStreak: g.bestStreak,
      totalMistakes: g.mistakeSum,
      lastPlayedAt: g.lastPlayedAt,
    }))
    .sort((a, b) => b.plays - a.plays || String(a.game).localeCompare(String(b.game)));

  const weekRows = weeks.map((w) => ({
    start: w.start,
    end: w.end,
    plays: w.plays,
    games: w.games.size,
    current: w.current,
  }));

  const thisWeekIndex = weekRows.findIndex((w) => w.current);
  const thisWeek =
    thisWeekIndex >= 0 ? weekRows[thisWeekIndex] : { plays: 0, games: 0 };
  const highlights = deriveHighlights(weekRows);

  const favourite = favouriteGame(perGame);
  const strongest = strongestGames(perGame);
  const hardest = hardestGames(perGame);

  return {
    ...identity,
    totalPlays: plays.length,
    gamesPlayed: gameSet.size,
    firstPlayedAt,
    lastPlayedAt,
    thisWeek,
    weeks: weekRows,
    highlights,
    perGame,
    favouriteLabel: favourite
      ? `${labelFor(favourite.game)} (${pluralCount(favourite.plays, 'play')})`
      : '',
    strongestLabel: strongest
      .map((g) => `${labelFor(g.game)} (${g.avgMistakes.toFixed(1)} wrong/play)`)
      .join('; '),
    hardestLabel: hardest
      .map((g) => `${labelFor(g.game)} (${g.avgMistakes.toFixed(1)} wrong/play)`)
      .join('; '),
  };
}

// ---------------------------------------------------------------------------
// Sheet builders
// ---------------------------------------------------------------------------

// "1 play" / "2 plays" — a worksheet that says "1 plays" reads like a bug.
function pluralCount(n, one, many = `${one}s`) {
  return `${n} ${n === 1 ? one : many}`;
}

// Widths are in Excel "characters". Sized from the real content of each column
// (longest header, longest plausible value) rather than guessed evenly, so a
// teacher never has to drag a column edge before the sheet is readable.
const COLS = {
  // The summary sheet holds two different tables stacked in the same columns:
  // a label/value block (A/B) and the per-game table (A..G). Widths therefore
  // favour the per-game table, because the long descriptive strings in the
  // info blocks are the last cells on their row and simply overflow across the
  // empty columns to their right, which is how Excel renders them anyway.
  summary: [
    { wch: 30 }, // labels + game names
    { wch: 16 }, // values + Plays
    { wch: 12 }, // Players
    { wch: 13 }, // Wrong / play
    { wch: 11 }, // Avg streak
    { wch: 11 }, // Best streak
    { wch: 17 }, // Most recent play
  ],
  students: [
    { wch: 22 }, // Name
    { wch: 12 }, // Type
    { wch: 14 }, // Group
    { wch: 11 }, // Total plays
    { wch: 13 }, // Games played
    { wch: 16 }, // Plays this week
    { wch: 12 }, // Week streak
    { wch: 12 }, // Active weeks
    { wch: 13 }, // vs last week
    { wch: 34 }, // Favourite game
    { wch: 44 }, // Strongest games
    { wch: 44 }, // Hardest games
    { wch: 17 }, // First played
    { wch: 17 }, // Last played
  ],
  gameDetail: [
    { wch: 22 }, // Name
    { wch: 12 }, // Type
    { wch: 30 }, // Game
    { wch: 8 }, // Plays
    { wch: 12 }, // Wrong / play
    { wch: 11 }, // Avg streak
    { wch: 11 }, // Best streak
    { wch: 12 }, // Total wrong
    { wch: 17 }, // Last played
  ],
  weekly: [{ wch: 22 }, { wch: 12 }].concat(
    // 16 chars fits "2026-10-16 to 2026-10-23" without clipping.
    Array.from({ length: WEEKS }, () => ({ wch: 23 })),
    [{ wch: 12 }]
  ),
};

// Row heights in points. A taller blank/title row is what makes a sheet look
// composed rather than dumped; the body rows get a little breathing room so
// wrapped text in the strongest/hardest columns is legible.
const ROW = { title: 26, section: 20, header: 18, body: 30 };

// Applies a number format to every cell in a column, skipping blanks so empty
// cells stay genuinely empty rather than showing a formatted zero.
function formatColumn(sheet, colIndex, rowRange, z) {
  const XLSX = getXLSX();
  for (let r = rowRange.from; r <= rowRange.to; r += 1) {
    const cell = sheet[XLSX.utils.encode_cell({ r, c: colIndex })];
    if (cell) {
      cell.z = z;
      // Force the numeric type so the format actually renders as a number.
      if (typeof cell.v === 'number') cell.t = 'n';
    }
  }
}

// Writes a whole column of formats at once.
function formatColumns(sheet, colIndexes, rowRange, z) {
  for (const c of colIndexes) formatColumn(sheet, c, rowRange, z);
}

function range(startISO, endISO, offsetMinutes) {
  return `${formatInOffset(startISO, offsetMinutes, false)} to ${formatInOffset(
    endISO,
    offsetMinutes,
    false
  )}`;
}

function buildSummarySheet(data, meta) {
  const { classInfo, teachers, ordered, totals } = data;
  const { exportedAtLabel, tzName, weekStart, weekRows } = meta;

  const teacherNames = teachers
    .filter((t) => t.active !== false)
    .map((t) => t.name)
    .filter(Boolean);

  // Layout notes: one blank spacer row between blocks, a single-cell "section"
  // row per block, and the identifiers kept in a fixed order so two exports of
  // the same class diff cleanly. Em dashes rather than "not set" read as
  // deliberate in a printed document.
  const NONE = '—';

  const rows = [
    ['EZ Wonders — Class Data Export'],
    [],
    ['Exported', exportedAtLabel],
    ['Timezone', tzName || 'Caller timezone'],
    [],
    ['CLASS'],
    // A class can exist in play data before (or without) a ClassInfo row, so
    // every field falls back to something the teacher can still act on rather
    // than printing "undefined" into a document they may hand to a parent.
    ['Name', classInfo?.className || NONE],
    ['Alias', classInfo?.classAlias || classInfo?.className || NONE],
    ['Class identifier', classInfo?.classId || meta.classId],
    ['Class code', classInfo?.classCode || NONE],
    ['School year', classInfo?.classYear || NONE],
    [
      'Access',
      classInfo?.isPublic
        ? 'Public — students join with the class code'
        : 'Private — individual student codes',
    ],
    ['Teachers', teacherNames.length ? teacherNames.join(', ') : NONE],
    [],
    ['OVERVIEW'],
    ['Total plays', totals.plays],
    ['Students on the roster', totals.rostered],
    ['Students who have played', totals.whoPlayed],
    ['Other named players', totals.light],
    ['Different games played', totals.games],
    ['Plays in the current week', totals.thisWeekPlays],
    ['First play recorded', formatInOffset(totals.firstPlayedAt, meta.tzOffset) || NONE],
    ['Most recent play', formatInOffset(totals.lastPlayedAt, meta.tzOffset) || NONE],
    [],
    ['PER GAME'],
    ['Game', 'Plays', 'Players', 'Wrong / play', 'Avg streak', 'Best streak', 'Most recent play'],
  ];

  const gameHeaderRow = rows.length - 1;

  for (const game of totals.perGame) {
    rows.push([
      meta.labelFor(game.game),
      game.plays,
      game.players,
      Number(game.avgMistakes.toFixed(2)),
      Number(game.avgStreak.toFixed(2)),
      game.bestStreak,
      formatInOffset(game.lastPlayedAt, meta.tzOffset),
    ]);
  }

  if (!totals.perGame.length) {
    rows.push(['No plays recorded yet', '', '', '', '', '', '']);
  }

  const gameLastRow = rows.length - 1;

  rows.push([]);
  rows.push(['CURRENT WEEK']);
  rows.push([
    'Week begins',
    formatInOffset(weekStart, meta.tzOffset, false),
  ]);
  rows.push(['Week spans', `${weekRows.length} weeks of history in the Weekly sheet`]);
  rows.push([]);
  rows.push(['HOW TO READ THIS WORKBOOK']);
  rows.push([
    'Students',
    'One row per student: totals, this week, streak, and their strongest / hardest games.',
  ]);
  rows.push([
    'Game detail',
    'One row per student and game, so per-game averages can be filtered or pivoted.',
  ]);
  rows.push([
    'Weekly',
    'Plays per student for each of the last 8 weeks, oldest first.',
  ]);
  rows.push([
    'Note',
    'Weeks begin Friday at noon and follow the timezone of the device that exported.',
  ]);
  rows.push([
    'Note',
    '"Wrong / play" is an average. Plays recorded before mistake tracking count as 0.',
  ]);

  const XLSX = getXLSX();
  const sheet = XLSX.utils.aoa_to_sheet(rows);
  sheet['!cols'] = COLS.summary;
  sheet['!merges'] = [{ s: { r: 0, c: 0 }, e: { r: 0, c: 1 } }];

  // Two decimals on the per-game average columns only, so integer columns stay
  // clean and a blank cell never renders as "0.00".
  if (totals.perGame.length) {
    formatColumns(sheet, [3, 4], { from: gameHeaderRow + 1, to: gameLastRow }, '0.00');
  }

  // Taller title row; section rows get a little lift so the blocks separate
  // visually even though this build cannot colour them.
  const rowHeights = [];
  rowHeights[0] = { hpt: ROW.title };
  for (let r = 0; r < rows.length; r += 1) {
    const first = rows[r] && rows[r][0];
    if (
      first === 'CLASS' ||
      first === 'OVERVIEW' ||
      first === 'PER GAME' ||
      first === 'CURRENT WEEK' ||
      first === 'HOW TO READ THIS WORKBOOK'
    ) {
      rowHeights[r] = { hpt: ROW.section };
    }
  }
  rowHeights[gameHeaderRow] = { hpt: ROW.header };
  sheet['!rows'] = rowHeights;

  return sheet;
}

// Student login codes are deliberately NOT exported: this workbook is a class
// report a teacher may print or share, and the code is the child's credential.
const STUDENT_HEADER = [
  'Name',
  'Type',
  'Group',
  'Total plays',
  'Games played',
  'Plays this week',
  'Week streak',
  'Active weeks',
  'vs last week',
  'Favourite game',
  'Strongest games',
  'Hardest games',
  'First played',
  'Last played',
];

function buildStudentsSheet(students, meta) {
  const rows = [STUDENT_HEADER];

  for (const s of students) {
    rows.push([
      s.name,
      s.kind,
      // An empty group is written as a real null so the cell is blank and
      // ISBLANK()/pivots treat it as missing rather than as the string "".
      s.group ? s.group : null,
      s.totalPlays,
      s.gamesPlayed,
      s.thisWeek.plays,
      s.highlights.activeStreak,
      `${s.highlights.activeWeeks} of ${WEEKS}`,
      // Signed so the direction reads without checking the previous column.
      s.highlights.delta == null
        ? null
        : s.highlights.delta > 0
          ? `+${s.highlights.delta}`
          : String(s.highlights.delta),
      s.favouriteLabel,
      s.strongestLabel,
      s.hardestLabel,
      formatInOffset(s.firstPlayedAt, meta.tzOffset),
      formatInOffset(s.lastPlayedAt, meta.tzOffset),
    ]);
  }

  const XLSX = getXLSX();
  const sheet = XLSX.utils.aoa_to_sheet(rows);
  sheet['!cols'] = COLS.students;
  // Autofilter gives the teacher Excel's own sort/filter arrows on the header
  // row — the closest thing to a frozen header this writer can emit.
  sheet['!autofilter'] = {
    ref: XLSX.utils.encode_range({
      s: { r: 0, c: 0 },
      e: { r: Math.max(rows.length - 1, 1), c: STUDENT_HEADER.length - 1 },
    }),
  };
  sheet['!rows'] = [{ hpt: ROW.header }].concat(
    students.map(() => ({ hpt: ROW.body }))
  );
  return sheet;
}

function buildGameDetailSheet(students, meta) {
  const header = [
    'Name',
    'Type',
    'Game',
    'Plays',
    'Wrong / play',
    'Avg streak',
    'Best streak',
    'Total wrong',
    'Last played',
  ];

  const rows = [header];
  for (const s of students) {
    for (const g of s.perGame) {
      rows.push([
        s.name,
        s.kind,
        meta.labelFor(g.game),
        g.plays,
        Number(g.avgMistakes.toFixed(2)),
        Number(g.avgStreak.toFixed(2)),
        g.bestStreak,
        g.totalMistakes,
        formatInOffset(g.lastPlayedAt, meta.tzOffset),
      ]);
    }
  }

  if (rows.length === 1) {
    rows.push(['No plays recorded yet', '', '', '', '', '', '', '', '']);
  }

  const XLSX = getXLSX();
  const sheet = XLSX.utils.aoa_to_sheet(rows);
  sheet['!cols'] = COLS.gameDetail;
  sheet['!autofilter'] = {
    ref: XLSX.utils.encode_range({
      s: { r: 0, c: 0 },
      e: { r: Math.max(rows.length - 1, 1), c: header.length - 1 },
    }),
  };
  if (rows.length > 1) {
    // Two decimals on the two average columns, so 6 and 6.33 line up as numbers.
    formatColumns(sheet, [4, 5], { from: 1, to: rows.length - 1 }, '0.00');
  }
  sheet['!rows'] = [{ hpt: ROW.header }].concat(
    Array.from({ length: Math.max(rows.length - 1, 0) }, () => ({ hpt: ROW.header }))
  );
  return sheet;
}

function buildWeeklySheet(students, meta) {
  // Oldest week first, so the sheet reads left-to-right like the page's chart.
  // The header carries only the dates: the row above already distinguishes
  // "this week", and repeating it in every header cell made the row unreadable
  // at a glance in a narrow window.
  const lastIndex = meta.weekRows.length - 1;
  const weekHeaders = meta.weekRows.map(
    (w) => range(w.start, w.end, meta.tzOffset)
  );

  const header = ['Name', 'Type', ...weekHeaders, 'Last 8 weeks'];
  const rows = [header];

  for (const s of students) {
    const playsPerWeek = s.weeks.map((w) => w.plays);
    rows.push([
      s.name,
      s.kind,
      ...playsPerWeek,
      playsPerWeek.reduce((a, b) => a + b, 0),
    ]);
  }

  const XLSX = getXLSX();
  const sheet = XLSX.utils.aoa_to_sheet(rows);
  sheet['!cols'] = COLS.weekly;
  sheet['!autofilter'] = {
    ref: XLSX.utils.encode_range({
      s: { r: 0, c: 0 },
      e: { r: Math.max(rows.length - 1, 1), c: header.length - 1 },
    }),
  };

  // Mark the current week by renaming its header cell, so the newest column is
  // identifiable without a legend row above the table (which would break the
  // autofilter reference).
  const currentCol = 2 + lastIndex;
  const currentCell = sheet[XLSX.utils.encode_cell({ r: 0, c: currentCol })];
  if (currentCell) currentCell.v = `${weekHeaders[lastIndex]} (current)`;

  sheet['!rows'] = [{ hpt: ROW.header }].concat(
    students.map(() => ({ hpt: ROW.header }))
  );
  return sheet;
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

// Builds the workbook and returns a Node Buffer of .xlsx bytes.
//
// options:
//   classId        (required)
//   weekStart      ISO string of the CALLER's local Friday-noon boundary
//   tzOffset       Date#getTimezoneOffset() from the caller (minutes)
//   tzName         IANA name, display only
//   gameLabels     { [gameKey]: "emoji Label" }
async function buildClassWorkbook({
  classId,
  weekStart,
  tzOffset,
  tzName,
  gameLabels,
  now = new Date(),
  merges,
}) {
  const start = parseDate(weekStart) || weekStartFridayNoon(now);
  const historyStart = new Date(start.getTime() - (WEEKS - 1) * WEEK_MS);
  const offset = Number.isFinite(Number(tzOffset)) ? Number(tzOffset) : 0;

  const { classInfo, teachers, sessions, ordered, labelFor } = await gatherClassData(classId, {
    weekStart: start,
    gameLabels,
    merges,
  });

  const students = ordered.map((identity) =>
    summarizeIdentity(identity, { weekStart: start, historyStart, labelFor })
  );

  // The week axis itself comes from the calendar, not from the data, so an
  // entirely idle class still gets 8 labelled columns.
  const weekRows = Array.from({ length: WEEKS }, (_, i) => ({
    start: new Date(historyStart.getTime() + i * WEEK_MS),
    end: new Date(historyStart.getTime() + (i + 1) * WEEK_MS),
    current: i === WEEKS - 1,
  }));

  // Class-wide aggregates. Derived from `sessions` rather than from the
  // per-student sums, so a play attributed to nobody (a legacy row with no name)
  // still counts toward the class totals instead of vanishing.
  const gamesPlayed = new Set();
  const gameAgg = new Map();
  let firstPlayedAt = null;
  let lastPlayedAt = null;
  let thisWeekPlays = 0;

  for (const session of sessions) {
    gamesPlayed.add(session.game);
    const completedAt = parseDate(session.completedAt);

    if (completedAt) {
      if (!firstPlayedAt || completedAt < firstPlayedAt) firstPlayedAt = completedAt;
      if (!lastPlayedAt || completedAt > lastPlayedAt) lastPlayedAt = completedAt;
      if (completedAt >= start) thisWeekPlays += 1;
    }

    if (!gameAgg.has(session.game)) {
      gameAgg.set(session.game, {
        game: session.game,
        plays: 0,
        players: new Set(),
        mistakeSum: 0,
        streakSum: 0,
        bestStreak: 0,
        lastPlayedAt: null,
      });
    }
    const g = gameAgg.get(session.game);
    g.plays += 1;
    g.players.add((session.playerName || 'Guest').toString().trim());
    g.mistakeSum += Number(session.mistakes) || 0;
    g.streakSum += Number(session.peakStreak) || 0;
    g.bestStreak = Math.max(g.bestStreak, Number(session.peakStreak) || 0);
    if (completedAt && (!g.lastPlayedAt || completedAt > g.lastPlayedAt)) {
      g.lastPlayedAt = completedAt;
    }
  }

  const perGame = [...gameAgg.values()]
    .map((g) => ({
      game: g.game,
      plays: g.plays,
      players: g.players.size,
      avgMistakes: g.plays ? g.mistakeSum / g.plays : 0,
      avgStreak: g.plays ? g.streakSum / g.plays : 0,
      bestStreak: g.bestStreak,
      lastPlayedAt: g.lastPlayedAt,
    }))
    .sort((a, b) => b.plays - a.plays || String(a.game).localeCompare(String(b.game)));

  const rostered = students.filter((s) => s.kind === 'Rostered');
  const totals = {
    plays: sessions.length,
    rostered: rostered.length,
    whoPlayed: students.filter((s) => s.kind === 'Rostered' && s.totalPlays > 0).length,
    light: students.filter((s) => s.kind !== 'Rostered' && s.totalPlays > 0).length,
    games: gamesPlayed.size,
    thisWeekPlays,
    firstPlayedAt,
    lastPlayedAt,
    perGame,
  };

  const meta = {
    classId,
    tzOffset: offset,
    tzName: sanitizeLabel(tzName).slice(0, 60),
    weekStart: start,
    weekRows,
    labelFor,
    exportedAtLabel: formatInOffset(now, offset),
  };

  const XLSX = getXLSX();
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    workbook,
    buildSummarySheet({ classInfo, teachers, ordered, totals }, meta),
    'Class Summary'
  );
  XLSX.utils.book_append_sheet(workbook, buildStudentsSheet(students, meta), 'Students');
  XLSX.utils.book_append_sheet(
    workbook,
    buildGameDetailSheet(students, meta),
    'Game detail'
  );
  XLSX.utils.book_append_sheet(workbook, buildWeeklySheet(students, meta), 'Weekly');

  const buffer = XLSX.write(workbook, {
    bookType: 'xlsx',
    type: 'buffer',
    compression: true,
  });

  return { buffer, students: students.length, plays: sessions.length };
}

// A filename that survives every OS: class identity plus the export date.
function buildExportFilename(classInfo, now = new Date()) {
  const raw =
    (classInfo && (classInfo.classAlias || classInfo.className || classInfo.classId)) || 'class';
  const slug =
    sanitizeLabel(raw)
      .replace(/[^a-zA-Z0-9 _-]/g, '')
      .trim()
      .replace(/\s+/g, '-')
      .toLowerCase() || 'class';
  const stamp = now.toISOString().slice(0, 10);
  return `${slug}-data-${stamp}.xlsx`;
}

module.exports = {
  buildClassWorkbook,
  buildExportFilename,
  weekStartFridayNoon,
  formatInOffset,
  // Exported for unit testing of the ranking/derivation logic.
  deriveHighlights,
  favouriteGame,
  strongestGames,
  hardestGames,
};
