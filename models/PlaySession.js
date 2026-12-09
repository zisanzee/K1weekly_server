const mongoose = require('mongoose');

const playSessionSchema = new mongoose.Schema({
  // Legacy sessions did not have a class. They are the original K1 class.
  classId: { type: String, required: true, default: 'k12026-pny', index: true },
  game: { type: String, required: true }, // e.g. "game1", "game2", "game3"
  // The CATALOGUE key for this game ('1'…'16', 'b1'), sent by the client. The
  // leaderboard trophies are weighted by the class's GameAccess row (featured /
  // main / previous), and those rows are keyed by THIS, not by the progressKey
  // in `game` — two different namespaces. Null on rows written before this
  // existed and on any slug the client could not resolve; every weighting
  // treats null as the main-list weight, so old history still counts.
  gameKey: { type: String, default: null },
  // Leaderboard trophies this ONE play banked (2 / 3 / 4), frozen at write time
  // from the class's GameAccess row. Stored rather than derived on read so that
  // a teacher toggling "featured" later cannot rewrite trophies already earned.
  //
  // READ BY THE LEADERBOARD ROUTES ONLY. It must never appear in a stats,
  // summary, plays-list or student-detail query — those count plays, and one
  // play is always one play for a teacher.
  //
  // Null on rows written before weighting existed; the aggregations count those
  // at the main weight (see TROPHY_SUM in server.js).
  trophyPoints: { type: Number, default: null },
  playerName: { type: String, default: 'Guest' },
  // The roster Student.studentId this play belongs to, when known (rostered
  // login, or a name-merge that resolved to a rostered primary). Null for
  // "light" public-class players who only ever gave a name.
  studentId: { type: String, default: null, index: true },
  // Set only on sessions that a student merge physically retagged: the
  // playerName this row had *before* the merge. Lets unmerge restore rows to
  // their exact pre-merge identity — null on never-merged rows.
  mergedFrom: { type: String, default: null },
  stars: { type: Number, required: true },
  totalRounds: { type: Number, required: true },
  peakStreak: { type: Number, default: 0 },
  // Only populated by time-trial style games (e.g. the bonus Phaser games)
  // that don't naturally fit the round/star scoring the numbered games use.
  elapsedSeconds: { type: Number },
  mistakes: { type: Number, default: 0 },
  completedAt: { type: Date, default: Date.now },
  // Soft-delete marker, set alongside the owning student's when a teacher
  // removes them. Every stats/leaderboard/summary query filters
  // `deletedAt: null`, so a removed student's history disappears immediately and
  // returns intact if the removal is undone. `deletedAt: null` also matches
  // documents without the field, so no migration is needed.
  deletedAt: { type: Date, default: null },
  // Coarse device info captured client-side at the end of a play session —
  // handy for spotting "this game lags on X" patterns in the classroom.
  // Note: the inner classification field is called `kind`, not `type` —
  // Mongoose reads a nested `type` key as a type-declaration shorthand,
  // which would break this subdocument.
  device: {
    kind: { type: String, enum: ['mobile', 'tablet', 'desktop', 'unknown'], default: 'unknown' },
    os: { type: String, default: 'Unknown OS' },
    browser: { type: String, default: 'Unknown browser' },
    userAgent: { type: String },
  },
});

playSessionSchema.index({ classId: 1, playerName: 1, game: 1 });
// Supports the weekly leaderboard query ({ classId, completedAt: { $gte } })
// without scanning every session for the class.
playSessionSchema.index({ classId: 1, completedAt: -1 });

module.exports = mongoose.model('PlaySession', playSessionSchema);
