require('dotenv').config();

const dns = require('dns');
dns.setServers(['8.8.8.8', '1.1.1.1']);

const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const compression = require('compression');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const { Resend } = require('resend');

const PlaySession = require('./models/PlaySession');
const GameAccess = require('./models/GameAccess');
const Teacher = require('./models/Teacher');
const ClassInfo = require('./models/ClassInfo');
const Student = require('./models/Student');
const SystemConfig = require('./models/SystemConfig');
const PlayerMerge = require('./models/PlayerMerge');
const {
  autoDetectMerges,
  autoDetectMergesOrdered,
  applyNameMerge,
  resolveCanonicalName,
  invalidateAutoMergeCache,
} = require('./identity');
const { lookupTeacher, getClasses, isKnownClass } = require('./directory');
const { buildClassWorkbook, buildExportFilename } = require('./classExportXlsx');

const app = express();

// Accept any non-empty alphanumeric game key — adding new games to the
// frontend catalog requires no server-side edit at all. The GameAccess
// collection is the source of truth for which games have been added.
const GAME_KEY_RE = /^[a-zA-Z0-9_]+$/;

// The two shelves a class can hold games on. 'main' is the regular game list on
// the homepage; 'secondary' is the separate "previous games" list. Anything
// else is rejected rather than coerced, so a typo can never silently bury a
// game on the wrong list. Kept at module scope so it is declared before the
// routes that reference it (the game-access block is far below).
const GAME_LISTS = ['main', 'secondary'];

// Normalises a client-supplied list name. Absent/empty means 'main', which is
// what every pre-existing caller and every legacy row implies.
function parseGameList(value) {
  if (value === undefined || value === null || value === '') return 'main';
  const normalized = value.toString().trim().toLowerCase();
  return GAME_LISTS.includes(normalized) ? normalized : null;
}

const PORT = process.env.PORT || 4000;
const LEGACY_CLASS_ID = 'k12026-pny';

const rawOrigins =
  process.env.ALLOWED_ORIGINS || process.env.ALLOWED_ORIGIN || '*';

const allowedOrigins = rawOrigins
  .split(',')
  .map((origin) => origin.trim().replace(/\/$/, ''))
  .filter(Boolean);

app.use(
  cors({
    // The class export responds with Content-Disposition, which the browser
    // treats as a forbidden header unless it is explicitly exposed. Without
    // this the download still works, but the filename the server chose (which
    // contains the class name) is invisible to the frontend and it falls back
    // to a generic one.
    exposedHeaders: ['Content-Disposition'],
    origin(origin, callback) {
      // Allows curl, server health checks, and other requests without Origin.
      if (!origin) return callback(null, true);

      const normalizedOrigin = origin.replace(/\/$/, '');

      if (
        allowedOrigins.includes('*') ||
        allowedOrigins.includes(normalizedOrigin)
      ) {
        return callback(null, true);
      }

      console.warn(`CORS blocked origin: ${origin}`);
      return callback(new Error('Not allowed by CORS'));
    },
  })
);

// Gzip/deflate every response. The JSON payloads here are large and highly
// repetitive (stats rows, plays pages, game-access lists), so this is a
// several-fold reduction on the wire for a few lines of code — and the
// audience is largely school wifi.
app.use(compression());

// Security headers. `crossOriginResourcePolicy` is relaxed to `cross-origin`
// because the frontend is served from a different origin than this API, and
// the strict same-origin default would let browsers block the responses.
// `contentSecurityPolicy` is disabled deliberately: this server only ever
// returns JSON, never HTML, so a CSP here protects nothing and risks
// interfering with error pages / CORS preflights.
app.use(
  helmet({
    contentSecurityPolicy: false,
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    // Render terminates TLS in front of this process, so without this the
    // Referrer-Policy is the only header it can infer reliably. Emitting
    // HSTS is safe because the public origin is always HTTPS.
    hsts: { maxAge: 15552000, includeSubDomains: true },
  })
);

// Cap the request body. The default is already 100kb, but stating it makes the
// limit explicit and prevents a future Express default change from silently
// widening it. Every endpoint here takes small JSON objects; /api/plays is the
// largest at a few hundred bytes.
app.use(express.json({ limit: '100kb' }));

// Prevent browsers from caching any API response. Without this, a stale
// cached 5xx or empty response can lock users on the loading spinner even
// after the server recovers — the only fix would be manually clearing
// their cache. Applies to every route; individual routes can override if
// needed (none do for now).
app.use('/api', (_req, res, next) => {
  res.set('Cache-Control', 'no-store, max-age=0');
  next();
});

// Hard request timeout — if any route handler (including slow DB queries)
// takes longer than 15 s, the connection is terminated with a 504 so the
// client gets a clear signal instead of an indefinite hang.
app.use((_req, res, next) => {
  const timer = setTimeout(() => {
    if (!res.headersSent) {
      res.status(504).json({ error: 'Request timed out — please try again.' });
    }
  }, 15_000);

  res.on('finish', () => clearTimeout(timer));
  res.on('close', () => clearTimeout(timer));

  next();
});

// Accept any slug that starts with a letter followed by alphanumeric chars
// (e.g. "game1", "game7", "bonusGame1") — no need to re-deploy the server
// when adding new games to the frontend.
const GAME_SLUG_RE = /^[a-zA-Z][a-zA-Z0-9]*$/;

// Deliberately does NOT touch MongoDB. This exists so the keep-warm cron has
// something cheap and reliable to hit: /api/health runs a real database ping,
// which on a cold Render instance means the wake-up has to initialise the
// connection pool AND wait for an Atlas round trip before responding — so the
// warm-up request was itself slow, and could time out before the container was
// actually warm. `ping` returns as soon as Express is listening, which is
// exactly the signal "the instance is awake" is supposed to mean.
//
// It is not a health check — it says nothing about the database. Use
// /api/health for that.
app.get('/api/ping', (_req, res) => {
  res.json({ ok: true });
});

app.get('/api/health', async (req, res) => {
  try {
    // A real round-trip to MongoDB — this keeps the connection pool warm
    // for the cron job (Render spin-down prevention) and prevents MongoDB
    // Atlas free-tier clusters from pausing after inactivity. The ping is
    // sub-millisecond when the connection is already established.
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.db.admin().ping();
    }
    res.json({ ok: true, dbState: mongoose.connection.readyState });
  } catch {
    res.status(503).json({ ok: false, dbState: mongoose.connection.readyState });
  }
});

// Validates a teacher code against the DB and returns everything the
// frontend needs to populate the zustand player store. This replaces the
// old hardcoded TEACHER_CODES mirror — the server is the single source of
// ---------------------------------------------------------------------------
// Rate limiting
// ---------------------------------------------------------------------------
// Apply ONLY to endpoints that are unauthenticated (or cheap to hit) and where
// guessing has real value. The authenticated write paths are deliberately left
// unlimited: a whole class can legitimately burst through /api/plays as
// children finish rounds at the same moment, and throttling that would drop
// genuine play history.
//
// `trust proxy` is required because Render terminates TLS in front of this
// process — without it every request appears to come from the proxy's IP and
// one visitor would exhaust the budget for everybody.
app.set('trust proxy', 1);

// Shared by every limiter: a JSON 429 in the shape the frontend already
// understands, so `new Error(body.error)` surfaces something readable.
function rateLimited(_req, res) {
  res.status(429).json({ error: 'Too many attempts. Please wait a moment and try again.' });
}

// Code guessing surface: someone could brute-force short student/teacher codes.
// Windows are generous because a whole class behind ONE school NAT shares an
// IP, so a tight per-IP cap would lock out legitimate students.
const codeLookupLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  limit: 60,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  handler: rateLimited,
});

const loginLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  limit: 40,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  handler: rateLimited,
});

// Play logging is fire-and-forget from games; the cap exists only to stop a
// runaway loop, so it sits far above any realistic classroom burst.
const playsLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 120,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  handler: rateLimited,
});

const feedbackLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  handler: rateLimited,
});

// truth for teacher auth.
app.post('/api/teacher-login', loginLimiter, async (req, res) => {
  try {
    const { code } = req.body;
    const teacher = await lookupTeacher(code);
    if (!teacher) {
      return res.status(401).json({ error: 'Invalid teacher code' });
    }
    res.json(teacher);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not validate teacher code' });
  }
});

app.get('/api/classes', async (req, res) => {
  try {
    // Admin (when a credential is present) sees every class enriched with
    // summary info; the public/player path keeps the original lightweight list
    // (id/name/classType) so existing callers are unaffected.
    if (req.query.teacherCode || req.body?.teacherCode) {
      const admin = await requireAdmin(req, res);
      if (!admin) return;
      const classes = await ClassInfo.find().lean();

      // Count DISTINCT identities per class, not just roster records. A class's
      // real students include public-class "light" players who only ever gave a
      // name (no Student record), so we union non-merged roster names with the
      // distinct playerNames seen in play sessions. Batched into one roster read
      // plus one aggregation so the count is stable no matter how many classes.
      const [roster, playRows] = await Promise.all([
        Student.find({ mergedInto: null })
          .select('classId nickname fullName -_id')
          .lean(),
        PlaySession.aggregate([
          { $match: { playerName: { $nin: [null, '', 'Guest'] } } },
          { $group: { _id: '$classId', names: { $addToSet: '$playerName' } } },
        ]),
      ]);

      const identityNames = new Map(); // classId -> Set(display name)
      const addName = (classId, name) => {
        if (!classId) return;
        const trimmed = (name || '').toString().trim();
        if (!trimmed || trimmed === 'Guest') return;
        let set = identityNames.get(classId);
        if (!set) {
          set = new Set();
          identityNames.set(classId, set);
        }
        set.add(trimmed);
      };
      for (const s of roster) {
        addName(s.classId, s.nickname);
        addName(s.classId, s.fullName);
      }
      for (const row of playRows) {
        for (const name of row.names || []) addName(row._id, name);
      }

      const rows = await Promise.all(
        classes.map(async (classroom) => {
          const teacherCount = await Teacher.countDocuments({
            classId: classroom.classId,
            active: { $ne: false },
          });
          return {
            id: classroom.classId,
            classId: classroom.classId,
            name: classroom.className,
            className: classroom.className,
            classAlias: classroom.classAlias || classroom.className,
            classYear: classroom.classYear || null,
            classCode: classroom.classCode || null,
            classType: classroom.classType || 'k1',
            isPublic: Boolean(classroom.isPublic),
            active: classroom.active !== false,
            teacherCount,
            studentCount: identityNames.get(classroom.classId)?.size || 0,
          };
        })
      );
      return res.json(rows);
    }

    res.json(await getClasses());
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load classes' });
  }
});

// Class detail. Admin: any class. Teacher: only their own. The teacher list is
// derived from Teacher (not stored on the class) so it can't go stale.
app.get('/api/classes/:classId', async (req, res) => {
  try {
    const { classId } = req.params;
    if (!(await isKnownClass(classId))) {
      return res.status(404).json({ error: 'Class not found' });
    }

    if (req.query.teacherCode || req.body?.teacherCode) {
      const actor = await requireClassAccess(req, res, classId);
      if (!actor) return;
    }

    const [classInfo, teachers] = await Promise.all([
      ClassInfo.findOne({ classId }).lean(),
      Teacher.find({ classId }).select('name code role active -_id').lean(),
    ]);

    res.json({
      classId,
      className: classInfo?.className || classId,
      classAlias: classInfo?.classAlias || classInfo?.className || classId,
      classYear: classInfo?.classYear || null,
      classCode: classInfo?.classCode || null,
      classType: classInfo?.classType || 'k1',
      isPublic: Boolean(classInfo?.isPublic),
      active: classInfo?.active !== false,
      image: classInfo?.image || null,
      teachers: teachers.map((teacher) => teacher.name),
      teacherList: teachers.map((teacher) => ({
        name: teacher.name,
        code: teacher.code,
        role: teacher.role || 'teacher',
        active: teacher.active !== false,
      })),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load class information' });
  }
});

// Admin-only: create a class plus its initial teacher list. New classes default
// to Private unless the admin opts into Public at creation time.
app.post('/api/classes', async (req, res) => {
  try {
    const admin = await requireAdmin(req, res);
    if (!admin) return;

    const className = (req.body.className || '').toString().trim().slice(0, 80);
    const classYear = (req.body.classYear || '').toString().trim().slice(0, 20) || null;
    const classAlias =
      (req.body.classAlias || '').toString().trim().slice(0, 80) || className;
    const classCode = (req.body.classCode || '').toString().trim();
    const isPublic = req.body.isPublic === true;
    const classId =
      (req.body.classId || '').toString().trim() || `cls${Date.now().toString(36)}`;

    if (!className) return res.status(400).json({ error: 'className is required' });
    if (!classCode) return res.status(400).json({ error: 'classCode is required' });
    if (await ClassInfo.exists({ classId })) {
      return res.status(409).json({ error: 'That class id already exists' });
    }

    const conflict = await findCodeOwner(classCode);
    if (conflict) {
      return res
        .status(409)
        .json({ error: 'That class code is already taken', reason: conflict });
    }

    // Validate the whole teacher list up-front so a create can't half-succeed.
    const teacherInput = Array.isArray(req.body.teachers) ? req.body.teachers : [];
    const normalizedTeachers = [];
    for (const t of teacherInput) {
      const name = (t.name || '').toString().trim().slice(0, 80);
      const code = (t.teacherCode || t.code || '').toString().trim();
      if (!name || !code) {
        return res.status(400).json({ error: 'Each teacher needs a name and a code' });
      }
      const teacherConflict = await findCodeOwner(code);
      if (teacherConflict) {
        return res
          .status(409)
          .json({ error: `Teacher code "${code}" is already taken`, reason: teacherConflict });
      }
      normalizedTeachers.push({ name, code });
    }
    const codeSet = new Set(normalizedTeachers.map((t) => t.code));
    if (codeSet.size !== normalizedTeachers.length) {
      return res.status(409).json({ error: 'Duplicate teacher codes in the request' });
    }

    await ClassInfo.create({
      classId,
      className,
      classAlias,
      classYear,
      classCode,
      isPublic,
      active: true,
    });

    if (normalizedTeachers.length > 0) {
      await Teacher.insertMany(
        normalizedTeachers.map((t) => ({
          code: t.code,
          name: t.name,
          classId,
          role: 'teacher',
        }))
      );
    }

    res.status(201).json({ ok: true, classId });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not create class' });
  }
});

// Admin-only: update any class field, including its full teacher list. Teachers
// dropped from the list are soft-deactivated (never deleted) so historical
// stats rows that reference them keep resolving.
app.put('/api/classes/:classId', async (req, res) => {
  try {
    const admin = await requireAdmin(req, res);
    if (!admin) return;

    const { classId } = req.params;
    const classInfo = await ClassInfo.findOne({ classId });
    if (!classInfo) return res.status(404).json({ error: 'Class not found' });

    if ('classAlias' in req.body) {
      classInfo.classAlias =
        (req.body.classAlias || '').toString().trim().slice(0, 80) ||
        classInfo.classAlias ||
        classInfo.className;
    }
    if ('classYear' in req.body) {
      classInfo.classYear =
        (req.body.classYear || '').toString().trim().slice(0, 20) || null;
    }
    if ('isPublic' in req.body) classInfo.isPublic = req.body.isPublic === true;
    if ('active' in req.body) classInfo.active = req.body.active !== false;
    if ('image' in req.body) classInfo.image = req.body.image || null;

    if ('classCode' in req.body) {
      const classCode = (req.body.classCode || '').toString().trim();
      if (!classCode) return res.status(400).json({ error: 'classCode cannot be empty' });
      const conflict = await findCodeOwner(classCode, { classId });
      if (conflict) {
        return res
          .status(409)
          .json({ error: 'That class code is already taken', reason: conflict });
      }
      classInfo.classCode = classCode;
    }
    if ('className' in req.body) {
      classInfo.className = (req.body.className || '').toString().trim().slice(0, 80);
    }

    await classInfo.save();

    // Optional full teacher-list replacement. Each entry: { name, code }.
    if (Array.isArray(req.body.teachers)) {
      const existing = await Teacher.find({ classId });
      const byCode = new Map(existing.map((t) => [t.code, t]));
      const keepCodes = new Set();

      for (const t of req.body.teachers) {
        const name = (t.name || '').toString().trim().slice(0, 80);
        const code = (t.teacherCode || t.code || '').toString().trim();
        if (!name || !code) {
          return res.status(400).json({ error: 'Each teacher needs a name and a code' });
        }
        const existingTeacher = byCode.get(code);
        const conflict = await findCodeOwner(code, {
          teacherId: existingTeacher?._id,
        });
        if (conflict) {
          return res
            .status(409)
            .json({ error: `Teacher code "${code}" is already taken`, reason: conflict });
        }
        keepCodes.add(code);
        if (existingTeacher) {
          existingTeacher.name = name;
          existingTeacher.active = true;
          await existingTeacher.save();
        } else {
          await Teacher.create({ code, name, classId, role: 'teacher' });
        }
      }

      await Teacher.updateMany(
        { classId, code: { $nin: [...keepCodes] } },
        { $set: { active: false } }
      );
    }

    res.json({ ok: true, classInfo: classInfoPayload(classInfo) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not update class' });
  }
});

// Admin OR own-class teacher: flip just the public/private flag.
app.patch('/api/classes/:classId/public', async (req, res) => {
  try {
    const { classId } = req.params;
    const actor = await requireClassAccess(req, res, classId);
    if (!actor) return;

    if (typeof req.body.isPublic !== 'boolean') {
      return res.status(400).json({ error: 'isPublic must be true or false' });
    }

    const classInfo = await ClassInfo.findOneAndUpdate(
      { classId },
      { $set: { isPublic: req.body.isPublic } },
      { new: true }
    ).lean();
    if (!classInfo) return res.status(404).json({ error: 'Class not found' });

    res.json({ ok: true, classInfo: classInfoPayload(classInfo) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not update class privacy' });
  }
});

// Teacher (own class) OR admin: rename the class code, but only to a code that
// is free in the whole namespace (Q5: teacher-editable, subject to uniqueness).
app.patch('/api/classes/:classId/code', async (req, res) => {
  try {
    const { classId } = req.params;
    const actor = await requireClassAccess(req, res, classId);
    if (!actor) return;

    const classCode = (req.body.classCode || '').toString().trim();
    if (!classCode) return res.status(400).json({ error: 'classCode is required' });

    const conflict = await findCodeOwner(classCode, { classId });
    if (conflict) {
      return res
        .status(409)
        .json({ error: 'That class code is already taken', reason: conflict });
    }

    const classInfo = await ClassInfo.findOneAndUpdate(
      { classId },
      { $set: { classCode } },
      { new: true }
    ).lean();
    if (!classInfo) return res.status(404).json({ error: 'Class not found' });

    res.json({ ok: true, classInfo: classInfoPayload(classInfo) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not update class code' });
  }
});

// Teacher (own class) OR admin: edit the descriptive class fields a teacher is
// trusted with. Deliberately a SEPARATE route from the admin-only PUT above —
// that one also replaces the whole teacher list, which a teacher must never
// reach. classCode stays on its own endpoint, and isPublic on its own, so each
// concern keeps its own confirmation flow.
app.patch('/api/classes/:classId/details', async (req, res) => {
  try {
    const { classId } = req.params;
    const actor = await requireClassAccess(req, res, classId);
    if (!actor) return;

    const classInfo = await ClassInfo.findOne({ classId });
    if (!classInfo) return res.status(404).json({ error: 'Class not found' });

    if ('className' in req.body) {
      const className = (req.body.className || '').toString().trim().slice(0, 80);
      if (!className) {
        return res.status(400).json({ error: 'Class name cannot be empty' });
      }
      classInfo.className = className;
    }
    if ('classAlias' in req.body) {
      // Falls back to the class name when cleared, matching the admin editor.
      classInfo.classAlias =
        (req.body.classAlias || '').toString().trim().slice(0, 80) ||
        classInfo.className;
    }
    if ('classYear' in req.body) {
      classInfo.classYear =
        (req.body.classYear || '').toString().trim().slice(0, 20) || null;
    }

    await classInfo.save();
    res.json({ ok: true, classInfo: classInfoPayload(classInfo) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not update class information' });
  }
});

// A teacher editing THEIR OWN name and/or access code.
//
// The code is the only credential this app has, so a change is guarded by
// re-supplying the current one — knowing the session's own code is the proof of
// identity, and it stops a walk-up change on an unlocked device. The client also
// makes them type the new code twice, but that is only convenience; the check
// that matters is the currentCode comparison here.
app.patch('/api/teachers/me', async (req, res) => {
  try {
    const actor = await requireTeacher(req, res);
    if (!actor) return;

    // Re-read as a document — requireTeacher returns a lean projection without
    // the _id needed to exclude this row from the uniqueness check.
    const teacher = await Teacher.findOne({ code: actor.code });
    if (!teacher) return res.status(404).json({ error: 'Teacher not found' });

    // The single admin row's code is pinned to the ADMIN_CODE env var: the boot
    // migration downgrades any role:'admin' record whose code is not that value,
    // so renaming it here would be silently reverted (and could strand the
    // operator). Admin credentials are rotated by changing the env var instead.
    if (teacher.role === 'admin') {
      return res
        .status(403)
        .json({ error: 'The admin code is managed by the server environment and cannot be changed here' });
    }

    if ('name' in req.body) {
      const name = (req.body.name || '').toString().trim().slice(0, 80);
      if (!name) return res.status(400).json({ error: 'Your name cannot be empty' });
      teacher.name = name;
    }

    const newCode = (req.body.newCode || '').toString().trim();
    if (newCode) {
      const currentCode = (req.body.currentCode || '').toString().trim();

      if (!currentCode || currentCode !== teacher.code) {
        return res.status(401).json({ error: 'Your current code is incorrect' });
      }
      if (!/^[A-Za-z0-9_-]{4,60}$/.test(newCode)) {
        return res.status(400).json({
          error: 'Your new code must be 4–60 characters, using letters, numbers, - or _ only',
        });
      }
      // Trimmed both sides: a pasted " ABC123 " must not be accepted with the
      // whitespace — the login path trims too, so the stored value has to match
      // what will actually be typed next time.
      if (newCode === (teacher.code || '').trim()) {
        return res.status(400).json({ error: 'That is already your code' });
      }

      const conflict = await findCodeOwner(newCode, { teacherId: teacher._id });
      if (conflict) {
        return res
          .status(409)
          .json({ error: `The code "${newCode}" is already taken`, reason: conflict });
      }
      teacher.code = newCode;
    }

    await teacher.save();

    // Return the same identity shape as /api/teacher-login so the client can
    // swap its stored credential and stay signed in (a code change would
    // otherwise sign the device out on its next validation).
    const identity = await lookupTeacher(teacher.code);
    res.json({ ok: true, teacher: identity });
  } catch (err) {
    // findCodeOwner() closes the common race, but two simultaneous renames to
    // the same free code can still slip past it and collide on the unique
    // index. That is a conflict, not a server fault — report it as one.
    if (err.code === 11000) {
      return res.status(409).json({ error: 'That code is already taken' });
    }
    console.error(err);
    res.status(500).json({ error: 'Could not update your profile' });
  }
});

// Roster for a class — teacher-only, same gating style as /api/stats.
app.get('/api/students', async (req, res) => {
  try {
    const teacher = await requireTeacher(req, res);
    if (!teacher) return;

    const students = await Student.find({ classId: teacher.classId, deletedAt: null })
      .sort({ createdAt: 1 })
      .select('studentId fullName nickname group code -_id');

    res.json(students);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load students' });
  }
});

// Adds a student to the requesting teacher's own class. The frontend
// generates a 6-char login code — the server stores it as-is and
// enforces uniqueness via the model's unique index.
app.post('/api/students', async (req, res) => {
  try {
    const teacher = await requireTeacher(req, res);
    if (!teacher) return;

    const nickname = (req.body.nickname || '').toString().trim().slice(0, 40);
    const fullName = (req.body.fullName || nickname || '').toString().trim().slice(0, 80);
    const group = (req.body.group || '').toString().trim().slice(0, 40);
    const code = (req.body.code || '').toString().trim().toUpperCase();

    if (!nickname) {
      return res.status(400).json({ error: 'nickname is required' });
    }

    if (!code || code.length !== 6) {
      return res.status(400).json({ error: 'A 6-character student code is required' });
    }

    // Check for duplicate code before attempting insert — gives a cleaner
    // error message than letting Mongo's unique constraint fail.
    const existing = await Student.findOne({ code });
    if (existing) {
      return res.status(409).json({ error: 'This code is already in use. Please try again.' });
    }

    const student = await Student.create({
      classId: teacher.classId,
      fullName,
      nickname,
      group,
      code,
    });

    res.status(201).json({
      studentId: student.studentId,
      fullName: student.fullName,
      nickname: student.nickname,
      group: student.group,
      code: student.code,
    });
  } catch (err) {
    console.error(err);
    // If the unique constraint fires despite the pre-check (race condition),
    // return a friendly message instead of the raw Mongo error.
    if (err.code === 11000) {
      return res.status(409).json({ error: 'This code is already in use. Please try again.' });
    }
    res.status(500).json({ error: 'Could not add student' });
  }
});

// Update a student's nickname and/or group. The code cannot be edited.
// Teacher-only, scoped to their own class.
app.put('/api/students/:studentId', async (req, res) => {
  try {
    const teacher = await requireTeacher(req, res);
    if (!teacher) return;

    const { studentId } = req.params;
    const nickname = (req.body.nickname || '').toString().trim().slice(0, 40);
    const group = (req.body.group || '').toString().trim().slice(0, 40);

    if (!nickname) {
      return res.status(400).json({ error: 'nickname is required' });
    }

    const student = await Student.findOneAndUpdate(
      { studentId, classId: teacher.classId },
      { $set: { nickname, group } },
      { new: true }
    ).select('studentId fullName nickname group code -_id');

    if (!student) {
      return res.status(404).json({ error: 'Student not found in your class' });
    }

    res.json(student);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not update student' });
  }
});

// Remove a student from the roster. Teacher-only, scoped to their own class.
// Soft-delete: the row and its play history are marked, not destroyed, so the
// removal can be undone (see .../restore) and only becomes permanent from the
// trash list.
app.delete('/api/students/:studentId', async (req, res) => {
  try {
    const teacher = await requireTeacher(req, res);
    if (!teacher) return;

    const { studentId } = req.params;

    const student = await Student.findOne({
      studentId,
      classId: teacher.classId,
    }).lean();

    if (!student) {
      return res.status(404).json({ error: 'Student not found in your class' });
    }

    const now = new Date();
    await Student.updateOne(
      { _id: student._id },
      { $set: { deletedAt: now, deletedBy: teacher.code } }
    );
    await softDeleteStudentPlaySessions(teacher.classId, student, teacher.code);

    res.json({ ok: true, deletedAt: now.toISOString() });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not delete student' });
  }
});

// ---------------------------------------------------------------------------
// Class-scoped students + player-identity merge. Admin may target any class;
// a teacher only their own. The legacy /api/students routes above stay intact
// for backward compatibility, but the redesigned panel uses these.
// ---------------------------------------------------------------------------

// The merge UI's source list: roster students UNION the distinct playerNames
// seen in play sessions, so name-only "light" kids (no Student record) can be
// merged too. Merged-away roster students are excluded from the primary list.
app.get('/api/classes/:classId/identities', async (req, res) => {
  try {
    const { classId } = req.params;
    const actor = await requireClassAccess(req, res, classId);
    if (!actor) return;

    // Detect + persist similar-name merges before listing, so the roster shows
    // the combined identities and the teacher can unmerge any of them.
    await autoDetectMerges(classId, 'auto');

    const [students, names] = await Promise.all([
      Student.find({ classId, mergedInto: null, deletedAt: null })
        .select('studentId nickname fullName code -_id')
        .lean(),
      // Reuses the same NOT_DELETED filter as stats/leaderboards, so a removed
      // player's name can't resurface here as a bare "light" identity.
      PlaySession.distinct('playerName', { classId, ...NOT_DELETED }),
    ]);

    const byName = new Map();
    for (const s of students) {
      const name = s.nickname || s.fullName;
      byName.set(name, {
        name,
        studentId: s.studentId,
        code: s.code || null,
        rostered: true,
      });
    }
    for (const name of names) {
      if (!name || byName.has(name)) continue;
      byName.set(name, { name, studentId: null, code: null, rostered: false });
    }

    const merges = await PlayerMerge.find({ classId, active: true }).lean();
    res.json({ identities: [...byName.values()], merges });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load player identities' });
  }
});

app.get('/api/classes/:classId/students', async (req, res) => {
  try {
    const { classId } = req.params;
    const actor = await requireClassAccess(req, res, classId);
    if (!actor) return;

    const students = await Student.find({ classId, deletedAt: null })
      .sort({ createdAt: 1 })
      .select('studentId fullName nickname group code mergedInto mergedAt -_id')
      .lean();

    res.json(
      students.map((s) => ({
        ...s,
        mergedInto: s.mergedInto ? String(s.mergedInto) : null,
      }))
    );
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load students' });
  }
});

// ---------------------------------------------------------------------------
// Excel export — one workbook per class, served as a file download.
//
// GET /api/classes/:classId/export.xlsx
//   teacherCode  authorisation code (admin may export any class; a teacher only
//                their own, enforced by requireClassAccess)
//   weekStart    ISO timestamp of the CALLER's local Friday-noon boundary, so
//                "this week" and the 8-week table follow the teacher's own
//                timezone rather than the server's.
//   tzOffset     Date#getTimezoneOffset() from the caller, used to render every
//                date in the sheet in the teacher's own local time.
//   tzName       IANA zone name, printed on the summary sheet only.
//   labels       JSON object of { gameKey: "emoji Label" }. This server has no
//                game registry, so the client supplies the display names it
//                already renders. Length-capped below to bound the URL.
//
// Why GET rather than POST: the client fetches it as a blob and hands it to a
// download link, and a plain GET keeps the request reproducible when debugging.
//
// Deliberately NOT rate limited. It is an authenticated, deliberate teacher
// action (the same class already bursts /api/stats and /api/plays), and a
// per-IP cap would throttle a whole school behind one NAT.
//
// Content-Length is deliberately not set: compression() may gzip this response,
// and a hand-set length would then disagree with the encoded body.
// ---------------------------------------------------------------------------
const MAX_LABELS_LENGTH = 4000;

app.get('/api/classes/:classId/export.xlsx', async (req, res) => {
  try {
    const { classId } = req.params;
    const actor = await requireClassAccess(req, res, classId);
    if (!actor) return;

    // Fold similar-name identities together before exporting, exactly like
    // /api/stats and /api/summary already do — otherwise the workbook could show
    // two rows for one child while the panel shows one.
    await autoDetectMerges(classId, 'auto');

    const rawLabels = (req.query.labels || '').toString();
    if (rawLabels.length > MAX_LABELS_LENGTH) {
      return res.status(400).json({ error: 'Game labels payload is too large' });
    }

    let gameLabels = null;
    if (rawLabels) {
      try {
        const parsed = JSON.parse(rawLabels);
        if (parsed && typeof parsed === 'object') gameLabels = parsed;
      } catch {
        // Bad labels are not worth failing an export over — the builder falls
        // back to a readable form of each raw game key.
        gameLabels = null;
      }
    }

    const now = new Date();
    const { buffer } = await buildClassWorkbook({
      classId,
      weekStart: (req.query.weekStart || '').toString().trim() || null,
      tzOffset: Number(req.query.tzOffset),
      tzName: (req.query.tzName || '').toString(),
      gameLabels,
      now,
    });

    const classInfo = await ClassInfo.findOne({ classId })
      .select('className classAlias classId -_id')
      .lean();
    const filename = buildExportFilename(classInfo, now);

    res.set({
      'Content-Type':
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="${filename}"`,
      // Belt and braces with the global /api no-store: an export is a snapshot
      // and must never be replayed from a browser cache.
      'Cache-Control': 'no-store, max-age=0',
    });
    res.end(buffer);
  } catch (err) {
    console.error(err);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Could not build the class export' });
    }
  }
});

app.post('/api/classes/:classId/students', async (req, res) => {
  try {
    const { classId } = req.params;
    const actor = await requireClassAccess(req, res, classId);
    if (!actor) return;

    const nickname = (req.body.nickname || '').toString().trim().slice(0, 40);
    const fullName =
      (req.body.fullName || nickname || '').toString().trim().slice(0, 80);
    const group = (req.body.group || '').toString().trim().slice(0, 40);
    const code = (req.body.code || '').toString().trim().toUpperCase();

    if (!nickname) return res.status(400).json({ error: 'nickname is required' });
    if (!code || code.length !== 6) {
      return res.status(400).json({ error: 'A 6-character student code is required' });
    }

    const conflict = await findCodeOwner(code);
    if (conflict) {
      return res
        .status(409)
        .json({ error: 'This code is already in use. Please try again.', reason: conflict });
    }

    const student = await Student.create({ classId, fullName, nickname, group, code });

    res.status(201).json({
      studentId: student.studentId,
      fullName: student.fullName,
      nickname: student.nickname,
      group: student.group,
      code: student.code,
      mergedInto: null,
      mergedAt: null,
    });
  } catch (err) {
    console.error(err);
    if (err.code === 11000) {
      return res.status(409).json({ error: 'This code is already in use. Please try again.' });
    }
    res.status(500).json({ error: 'Could not add student' });
  }
});

app.put('/api/classes/:classId/students/:studentId', async (req, res) => {
  try {
    const { classId, studentId } = req.params;
    const actor = await requireClassAccess(req, res, classId);
    if (!actor) return;

    const set = {};
    if ('nickname' in req.body) {
      const nickname = (req.body.nickname || '').toString().trim().slice(0, 40);
      if (!nickname) return res.status(400).json({ error: 'nickname is required' });
      set.nickname = nickname;
    }
    if ('fullName' in req.body) {
      set.fullName = (req.body.fullName || '').toString().trim().slice(0, 80);
    }
    if ('group' in req.body) {
      set.group = (req.body.group || '').toString().trim().slice(0, 40);
    }
    if ('code' in req.body) {
      const code = (req.body.code || '').toString().trim().toUpperCase();
      if (!code || code.length !== 6) {
        return res.status(400).json({ error: 'A 6-character student code is required' });
      }
      const conflict = await findCodeOwner(code, { studentId });
      if (conflict) {
        return res
          .status(409)
          .json({ error: 'This code is already in use. Please try again.', reason: conflict });
      }
      set.code = code;
    }

    const student = await Student.findOneAndUpdate(
      { studentId, classId },
      { $set: set },
      { new: true }
    ).lean();
    if (!student) return res.status(404).json({ error: 'Student not found in this class' });

    res.json({
      studentId: student.studentId,
      fullName: student.fullName,
      nickname: student.nickname,
      group: student.group,
      code: student.code,
      mergedInto: student.mergedInto ? String(student.mergedInto) : null,
      mergedAt: student.mergedAt || null,
    });
  } catch (err) {
    console.error(err);
    if (err.code === 11000) {
      return res.status(409).json({ error: 'This code is already in use. Please try again.' });
    }
    res.status(500).json({ error: 'Could not update student' });
  }
});

// Remove a student (soft). The row keeps its code and stays recoverable until
// it is permanently deleted from the trash list.
app.delete('/api/classes/:classId/students/:studentId', async (req, res) => {
  try {
    const { classId, studentId } = req.params;
    const actor = await requireClassAccess(req, res, classId);
    if (!actor) return;

    const student = await Student.findOne({ studentId, classId }).lean();
    if (!student) {
      return res.status(404).json({ error: 'Student not found in this class' });
    }
    if (student.deletedAt) {
      return res.status(409).json({ error: 'This student is already deleted' });
    }

    const now = new Date();
    await Student.updateOne(
      { _id: student._id },
      { $set: { deletedAt: now, deletedBy: actor.code } }
    );
    const hiddenSessions = await softDeleteStudentPlaySessions(
      classId,
      student,
      actor.code
    );

    // Returned so the client can offer an immediate undo without a refetch.
    res.json({
      ok: true,
      studentId,
      deletedAt: now.toISOString(),
      hiddenSessions,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not delete student' });
  }
});

// Deleted students for a class — the trash list.
app.get('/api/classes/:classId/students/deleted', async (req, res) => {
  try {
    const { classId } = req.params;
    const actor = await requireClassAccess(req, res, classId);
    if (!actor) return;

    const students = await Student.find({ classId, deletedAt: { $ne: null } })
      .sort({ deletedAt: -1 })
      .select('studentId nickname fullName code deletedAt deletedBy -_id')
      .lean();

    res.json(
      students.map((s) => ({
        studentId: s.studentId,
        name: s.nickname || s.fullName || 'Unnamed',
        code: s.code || null,
        deletedAt: s.deletedAt,
        deletedBy: s.deletedBy || null,
      }))
    );
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load deleted students' });
  }
});

// Undo a removal: clears the marker on the student and on their play history,
// so they reappear in the roster and in every stats view exactly as before.
app.post('/api/classes/:classId/students/:studentId/restore', async (req, res) => {
  try {
    const { classId, studentId } = req.params;
    const actor = await requireClassAccess(req, res, classId);
    if (!actor) return;

    const student = await Student.findOne({ studentId, classId }).lean();
    if (!student) {
      return res.status(404).json({ error: 'Student not found in this class' });
    }
    if (!student.deletedAt) {
      return res.status(409).json({ error: 'This student is not deleted' });
    }

    await Student.updateOne(
      { _id: student._id },
      { $set: { deletedAt: null, deletedBy: null } }
    );
    const restoredSessions = await restoreStudentPlaySessions(classId, student);

    res.json({ ok: true, studentId, restoredSessions });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not restore student' });
  }
});

// Permanently delete a student. Only reachable from the trash list, so a normal
// removal can never destroy data by accident — this is the explicit second step.
app.delete('/api/classes/:classId/students/:studentId/permanent', async (req, res) => {
  try {
    const { classId, studentId } = req.params;
    const actor = await requireClassAccess(req, res, classId);
    if (!actor) return;

    const student = await Student.findOne({ studentId, classId }).lean();
    if (!student) {
      return res.status(404).json({ error: 'Student not found in this class' });
    }
    // Require that it is already in the trash — this endpoint must never be used
    // as a one-shot destructive delete.
    if (!student.deletedAt) {
      return res.status(409).json({
        error: 'Remove the student first, then delete them permanently from the deleted list.',
      });
    }

    const names = [student.nickname, student.fullName]
      .map((n) => (n || '').toString().trim())
      .filter(Boolean);

    await Student.deleteOne({ _id: student._id });
    if (names.length > 0) {
      await PlaySession.deleteMany({ classId, playerName: { $in: names } });
    }

    res.json({ ok: true, studentId });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not permanently delete student' });
  }
});

// Deletes a name-only ("light") identity — a public-class kid who only ever gave
// a name and therefore has no Student row to delete. The only thing that makes
// the identity exist is its play sessions, so removing those removes the row.
// Both the teacher's live class structure AND the player's resolved classId are
// matched, since the two are not guaranteed to be the same string (unlike every
// other endpoint here, which can trust a single classId).
app.delete('/api/classes/:classId/identities/:name', async (req, res) => {
  try {
    const { classId } = req.params;
    const actor = await requireClassAccess(req, res, classId);
    if (!actor) return;

    // Express has already URL-decoded the param — decoding again would throw on
    // a legitimate name containing a literal '%' (e.g. "100%").
    const name = (req.params.name || '').trim();
    if (!name) {
      return res.status(400).json({ error: 'A player name is required' });
    }

    const classIds = [...new Set([classId, actor.classId].filter(Boolean))];

    // Safety net: never delete a name that is still a real roster student, even
    // if the caller asked for it — the server is the boundary and the UI must
    // not be able to turn a rostered student into a bare play-history wipe.
    // `deletedAt: null` so a REMOVED roster student doesn't block cleanup here —
    // their own sessions are already hidden by the student delete.
    const rostered = await Student.findOne({
      classId: { $in: classIds },
      deletedAt: null,
      $or: [{ nickname: name }, { fullName: name }],
    })
      .select('_id')
      .lean();
    if (rostered) {
      return res.status(409).json({
        error: 'This identity belongs to a roster student. Delete the student instead.',
      });
    }

    // A remaining active merge would keep deleting it from the merged list, so
    // clear the name out of any merge group and deactivate the group if that
    // empties it.
    const merges = await PlayerMerge.find({
      classId: { $in: classIds },
      active: true,
      members: name,
    });
    for (const merge of merges) {
      merge.members = merge.members.filter((member) => member !== name);
      if (merge.members.length === 0) merge.active = false;
      await merge.save();
    }
    // Deleting an identity can unblock a merge the detector previously skipped.
    for (const id of classIds) invalidateAutoMergeCache(id);

    // Soft: the name-only identity is hideable and restorable just like a
    // roster student, so an accidental tap on a child's name can be undone.
    const result = await PlaySession.updateMany(
      { classId: { $in: classIds }, playerName: name, deletedAt: null },
      { $set: { deletedAt: new Date(), deletedBy: actor.code || null } }
    );

    if (result.modifiedCount === 0) {
      return res.status(404).json({ error: 'That identity has no play history to remove' });
    }

    res.json({ ok: true, name, hiddenPlays: result.modifiedCount });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not delete this identity' });
  }
});

// Undo removing a name-only identity: unhide its play history so the name
// reappears in the roster and in the stats.
app.post('/api/classes/:classId/identities/:name/restore', async (req, res) => {
  try {
    const { classId } = req.params;
    const actor = await requireClassAccess(req, res, classId);
    if (!actor) return;

    const name = (req.params.name || '').trim();
    if (!name) return res.status(400).json({ error: 'A player name is required' });

    const classIds = [...new Set([classId, actor.classId].filter(Boolean))];
    const result = await PlaySession.updateMany(
      { classId: { $in: classIds }, playerName: name, deletedAt: { $ne: null } },
      { $set: { deletedAt: null, deletedBy: null } }
    );

    res.json({ ok: true, name, restoredPlays: result.modifiedCount });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not restore this identity' });
  }
});

// Merge 2+ name-identities within one class into a primary. Light public-class
// kids only ever gave a name, so merges are name-based (roster students fold in
// when their name matches). Sessions are physically retagged to the primary
// name while remembering their pre-merge name in `mergedFrom`, so unmerge can
// restore them exactly.
app.post('/api/classes/:classId/students/merge', async (req, res) => {
  try {
    const { classId } = req.params;
    const actor = await requireClassAccess(req, res, classId);
    if (!actor) return;

    let primaryName = (req.body.primaryName || '').toString().trim();
    let memberNames = Array.isArray(req.body.memberNames)
      ? req.body.memberNames.map((n) => n.toString().trim()).filter(Boolean)
      : [];

    // Also accept roster-id selections from the Students tab and map them to
    // names, since the merge itself is name-based.
    const mergedIds = Array.isArray(req.body.mergedStudentIds)
      ? req.body.mergedStudentIds
      : [];
    const idList = [req.body.primaryStudentId, ...mergedIds]
      .filter(Boolean)
      .map(String);
    if (idList.length > 0) {
      const docs = await Student.find({ classId, studentId: { $in: idList } }).lean();
      const byId = new Map(docs.map((d) => [d.studentId, d]));
      if (req.body.primaryStudentId) {
        const p = byId.get(String(req.body.primaryStudentId));
        if (p) primaryName = p.nickname || p.fullName;
      }
      for (const id of mergedIds) {
        const m = byId.get(String(id));
        if (m) memberNames.push(m.nickname || m.fullName);
      }
    }

    primaryName = primaryName.trim();
    memberNames = [...new Set(memberNames.filter((n) => n && n !== primaryName))];

    if (!primaryName) {
      return res.status(400).json({ error: 'A primary name is required' });
    }
    if (memberNames.length === 0) {
      return res.status(400).json({ error: 'Select at least one other identity to merge' });
    }

    // Enforce LIFO chains: a member that is itself the primary of an active
    // merge must be unmerged first, so restoring stays unambiguous.
    const blocking = await PlayerMerge.findOne({
      classId,
      active: true,
      primaryName: { $in: memberNames },
    }).lean();
    if (blocking) {
      return res.status(409).json({
        error: `"${blocking.primaryName}" is itself a merge target — unmerge it first`,
      });
    }

    // Shared with the automatic detector so manual and automatic merges behave
    // identically (same retag, same roster fold, same cache invalidation).
    await applyNameMerge(classId, { primaryName, members: memberNames }, actor.name);

    res.json({ ok: true, primaryName, merged: memberNames });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not merge students' });
  }
});

// Undo a single merge link. Accepts either a real studentId (roster student) or
// the literal "name" with body.memberName for a light, record-less identity.
app.post('/api/classes/:classId/students/:studentId/unmerge', async (req, res) => {
  try {
    const { classId, studentId } = req.params;
    const actor = await requireClassAccess(req, res, classId);
    if (!actor) return;

    let memberName = (req.body.memberName || '').toString().trim();
    let rosterStudent = null;
    if (studentId && studentId !== 'name') {
      rosterStudent = await Student.findOne({ classId, studentId }).lean();
      if (rosterStudent) memberName = rosterStudent.nickname || rosterStudent.fullName;
    }
    // The panel identifies record-less "light" names by name alone, but a merge
    // may also have folded in a roster student of that name. Resolve it so
    // unmerge clears its Student.mergedInto link too, not just the retagged
    // sessions — otherwise the roster record stays stuck as merged.
    if (!rosterStudent && memberName) {
      rosterStudent = await Student.findOne({
        classId,
        $or: [{ nickname: memberName }, { fullName: memberName }],
      }).lean();
    }
    if (!memberName) {
      return res.status(400).json({ error: 'A member name is required to unmerge' });
    }

    const merge = await PlayerMerge.findOne({ classId, active: true, members: memberName });
    if (!merge) {
      return res.status(404).json({ error: 'No active merge found for that identity' });
    }
    const primaryName = merge.primaryName;

    // Guard against LIFO violations: this member must not itself be a primary.
    const nested = await PlayerMerge.findOne({ classId, active: true, primaryName: memberName }).lean();
    if (nested) {
      return res.status(409).json({
        error: `Unmerge "${nested.primaryName}"'s own members before undoing this one`,
      });
    }

    // Restore the retagged sessions to their exact pre-merge name.
    await PlaySession.updateMany(
      { classId, playerName: primaryName, mergedFrom: memberName },
      [{ $set: { playerName: '$mergedFrom', mergedFrom: null } }]
    );

    // Restore the roster record and its session tags, if it was folded in.
    const primaryRoster = await Student.findOne({
      classId,
      $or: [{ nickname: primaryName }, { fullName: primaryName }],
    }).lean();
    if (rosterStudent && primaryRoster) {
      await PlaySession.updateMany(
        { classId, studentId: primaryRoster.studentId, playerName: memberName },
        { $set: { studentId: rosterStudent.studentId } }
      );
      await Student.updateOne(
        { _id: rosterStudent._id },
        { $set: { mergedInto: null, mergedAt: null, mergedBy: null } }
      );
    }

    merge.members = merge.members.filter((m) => m !== memberName);
    if (merge.members.length === 0) merge.active = false;
    await merge.save();

    // The merge set changed — let the next read re-run auto-detection.
    invalidateAutoMergeCache(classId);

    res.json({ ok: true, memberName, primaryName });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not unmerge student' });
  }
});

// ---------------------------------------------------------------------------
// Per-student detail stats — the teacher-only student data page.
// ---------------------------------------------------------------------------
// SECURITY IS THE WHOLE POINT OF THIS ROUTE, so it is layered:
//
//   1. requireClassAccess — admin may read any class, a teacher ONLY their own.
//      This is the real boundary; everything else is defence in depth.
//   2. The identity key is parsed strictly (400 when malformed).
//   3. Every lookup is filtered by the PATH's classId as well as the identity.
//      Without that, a teacher of class A could paste class B's studentId and
//      read a stranger's history — the guard alone only proves which class they
//      own, not that the child belongs to it.
//   4. A miss returns 404, never 403: a 403 would confirm the id exists
//      somewhere else, which is itself a leak.
//
// The `:studentKey` carries a prefix so the parse is unambiguous:
//   s_<studentId>  rostered child
//   n_<name>       "light" public-class child (no Student row), URI-encoded
// Mirrors src/games/studentKey.js on the frontend; both must agree.
const STUDENT_KEY_ROSTERED = 's_';
const STUDENT_KEY_NAME = 'n_';

// Expands one identity name into the FULL merge group it belongs to.
//
// WHY THIS IS NEEDED
// ---------------------------------------------------------------------------
// A merge can be recorded in two different ways, and the detail page has to
// honour both:
//
//   • PlayerMerge — the authoritative, name-based record. `primaryName` plus the
//     `members` folded into it. Sessions are retagged to the primary by
//     applyNameMerge(), so this is usually enough.
//   • Student.mergedInto — a roster row folded into another roster row, with its
//     play sessions retagged to the PRIMARY's studentId.
//
// The detail page used to match only `{ studentId } OR { playerName: primary }`.
// That silently dropped any session still carrying a member's own studentId or a
// pre-merge name variant that had not been retagged, so the page showed a
// FRAGMENT of the child's history while the stats panel (which runs
// autoDetectMerges first) showed the combined row. That is the discrepancy a
// teacher sees as "the numbers are wrong".
//
// Walks the merge graph transitively: a member can itself be the primary of an
// older merge, and the unmerge endpoint only allows undoing the most recent
// link, so chains do exist. `seen` bounds the walk so a malformed cycle cannot
// hang the request.
//
// Returns { names:Set<string>, studentIds:Set<string> }.
async function expandMergeGroup(classId, name, studentId = null) {
  const names = new Set();
  const studentIds = new Set();
  const pending = [];
  const seen = new Set();

  const seed = (name || '').toString().trim();
  if (seed) pending.push(seed);
  if (studentId) studentIds.add(studentId);

  // One read of the active merge set is cheaper and simpler than a query per
  // hop, and a class has at most a handful of merges.
  const merges = await PlayerMerge.find({ classId, active: true }).lean();

  // member name -> primary name, and primary name -> its members.
  const memberToPrimary = new Map();
  const primaryToMembers = new Map();
  for (const merge of merges) {
    const primary = (merge.primaryName || '').toString().trim();
    if (!primary) continue;
    if (!primaryToMembers.has(primary)) primaryToMembers.set(primary, new Set());
    for (const member of merge.members || []) {
      const m = (member || '').toString().trim();
      if (!m || m === primary) continue;
      memberToPrimary.set(m, primary);
      primaryToMembers.get(primary).add(m);
    }
  }

  while (pending.length) {
    const current = pending.pop();
    if (!current || seen.has(current)) continue;
    seen.add(current);
    names.add(current);

    // Walk DOWN into members and UP into the primary, so being addressed by
    // either a folded-away name or the primary yields the same whole group.
    for (const member of primaryToMembers.get(current) || []) pending.push(member);
    const up = memberToPrimary.get(current);
    if (up) pending.push(up);
  }

  // Resolve every name in the group to its roster row(s), so a session that was
  // tagged with a member's studentId is still counted even if its playerName was
  // never retagged.
  if (names.size > 0) {
    const roster = await Student.find({
      classId,
      $or: [
        { nickname: { $in: [...names] } },
        { fullName: { $in: [...names] } },
      ],
    })
      .select('studentId nickname fullName -_id')
      .lean();

    for (const student of roster) {
      if (student.studentId) studentIds.add(student.studentId);
      const n = (student.nickname || student.fullName || '').toString().trim();
      if (n) names.add(n);
    }
  }

  return { names, studentIds };
}

// Turns a :studentKey into the exact set of PlaySession filters that represent
// ONE child, or returns an error for the caller to send.
//
// Returns { filters, identity } where `filters` is a Mongo match fragment to be
// spread into the query alongside classId, and `identity` is what the page shows
// in its header.
async function resolveStudentIdentity(classId, rawKey) {
  const key = (rawKey || '').toString();
  if (!key) return { error: 'A student is required', status: 400 };

  if (key.startsWith(STUDENT_KEY_ROSTERED)) {
    const studentId = key.slice(STUDENT_KEY_ROSTERED.length).trim();
    if (!studentId) return { error: 'Invalid student key', status: 400 };

    // classId is in the FILTER, not just the guard — see note 3 above.
    const student = await Student.findOne({ classId, studentId, deletedAt: null })
      .select('studentId fullName nickname group code mergedInto -_id')
      .lean();
    if (!student) return { error: 'Student not found in this class', status: 404 };

    const name = (student.nickname || student.fullName || '').toString().trim();
    if (!name) return { error: 'That student has no name to report on', status: 400 };

    // A merged-away roster row is reported through its primary, so the page
    // shows the COMBINED history rather than one fragment of it.
    let primaryName = name;
    if (student.mergedInto) {
      const primary = await Student.findById(student.mergedInto)
        .select('nickname fullName classId -_id')
        .lean();
      // Belt and braces: only follow a merge that stays inside this class.
      if (primary && primary.classId === classId) {
        primaryName = (primary.nickname || primary.fullName || name).toString().trim() || name;
      }
    }

    // Collect the WHOLE merge group, not just this row's own id. A merge retags
    // sessions to the primary, but rows written before the merge (or tagged with
    // a member's own studentId) still carry a member name/id — matching only
    // `studentId` + `primaryName` dropped those, which is what made this page
    // disagree with the class-wide panel.
    const group = await expandMergeGroup(classId, primaryName, studentId);
    // Make sure this child's own identity is present even if no merge exists.
    group.names.add(name);
    if (primaryName) group.names.add(primaryName);
    group.studentIds.add(studentId);

    return {
      // Every name and every studentId in the group, so one child's combined
      // history is counted exactly once. The classId filter still bounds this to
      // one class, so a same-named child elsewhere can never leak in.
      filters: {
        $or: [
          { studentId: { $in: [...group.studentIds] } },
          { playerName: { $in: [...group.names] } },
        ],
      },
      identity: {
        kind: 'rostered',
        studentId,
        name: primaryName,
        group: student.group || '',
        code: student.code || null,
        mergedFrom: student.mergedInto ? name : null,
        // Shown on the page so a teacher can see WHY more plays are counted than
        // this one roster row holds.
        mergedNames: [...group.names].filter((n) => n !== primaryName),
      },
    };
  }

  if (key.startsWith(STUDENT_KEY_NAME)) {
    let name;
    try {
      name = decodeURIComponent(key.slice(STUDENT_KEY_NAME.length)).trim();
    } catch {
      return { error: 'Invalid student key', status: 400 };
    }
    if (!name) return { error: 'Invalid student key', status: 400 };
    if (name === 'Guest') {
      // "Guest" is the shared bucket for unnamed players — aggregating it would
      // show a class-wide blur, not one child.
      return { error: 'Guest plays are not attributable to a student', status: 400 };
    }

    // Fold this name to its merge primary, exactly like every other read path,
    // so a light child whose name was merged shows the combined history.
    const primaryName = (await resolveCanonicalName(classId, name)).toString().trim() || name;

    // Same group expansion as the rostered branch. This matters MORE for a light
    // identity: it has no studentId at all, so the group's names are the only
    // thing that can reunite a merged child's history — and a merge can chain
    // ("Ali" -> "Ali Hasan" -> "Ali Hasan Khan"), which the old two-name $in
    // could not follow.
    const group = await expandMergeGroup(classId, primaryName);
    group.names.add(name);
    group.names.add(primaryName);

    return {
      // Match every name in the group, plus any studentId those names resolve
      // to — a light child can be folded into a rostered identity, in which case
      // part of their history is tagged with a real studentId.
      filters:
        group.studentIds.size > 0
          ? {
              $or: [
                { studentId: { $in: [...group.studentIds] } },
                { playerName: { $in: [...group.names] } },
              ],
            }
          : { playerName: { $in: [...group.names] } },
      identity: {
        kind: 'light',
        studentId: null,
        name: primaryName,
        group: '',
        code: null,
        mergedFrom: primaryName === name ? null : name,
      },
    };
  }

  return { error: 'Invalid student key', status: 400 };
}

app.get('/api/classes/:classId/students/:studentKey/stats', async (req, res) => {
  try {
    const { classId, studentKey } = req.params;
    const actor = await requireClassAccess(req, res, classId);
    if (!actor) return;

    // Detect + persist similar-name merges BEFORE resolving the identity, exactly
    // like /api/stats, /api/summary and /api/plays already do. Without this the
    // detail page could resolve an identity the class-wide panel had already
    // folded away, so the two views disagreed about the same child's totals.
    await autoDetectMerges(classId, 'auto');

    const resolved = await resolveStudentIdentity(classId, studentKey);
    if (resolved.error) {
      return res.status(resolved.status).json({ error: resolved.error });
    }

    // The client's own local Friday-noon boundary wins, so a child in a
    // different timezone sees THEIR weeks. Falls back to the server's.
    const weekStart = parseWeekSince(req) || weekStartFridayNoon(new Date());
    const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
    const WEEKS = 8;
    // Oldest bucket first: start of the 8th week back.
    const historyStart = new Date(weekStart.getTime() - (WEEKS - 1) * WEEK_MS);

    const match = { classId, ...NOT_DELETED, ...resolved.filters };

    // One round-trip: $facet computes every number the page needs off a single
    // scan of this child's sessions. A child has tens of rows, so this is small;
    // separate queries would just be more latency on a Render cold start.
    const agg = await PlaySession.aggregate([
      { $match: match },
      {
        $facet: {
          // All-time totals.
          totals: [
            {
              $group: {
                _id: null,
                plays: { $sum: 1 },
                games: { $addToSet: '$game' },
                lastPlayedAt: { $max: '$completedAt' },
                firstPlayedAt: { $min: '$completedAt' },
              },
            },
          ],
          // This week only (Friday-noon boundary).
          thisWeek: [
            { $match: { completedAt: { $gte: weekStart } } },
            {
              $group: {
                _id: null,
                plays: { $sum: 1 },
                games: { $addToSet: '$game' },
              },
            },
          ],
          // Per-game breakdown that drives favourite / strongest / hardest.
          perGame: [
            {
              $group: {
                _id: '$game',
                plays: { $sum: 1 },
                // $avg ignores docs missing the field, but `mistakes` has a
                // schema default of 0, so early plays count as clean. Same
                // caveat the class-wide stats endpoint documents.
                avgMistakes: { $avg: '$mistakes' },
                avgStreak: { $avg: '$peakStreak' },
                bestStreak: { $max: '$peakStreak' },
                totalMistakes: { $sum: '$mistakes' },
                lastPlayedAt: { $max: '$completedAt' },
              },
            },
            { $sort: { plays: -1, _id: 1 } },
          ],
          // 8 weekly buckets. $dateDiff against the history start, floored to
          // whole weeks, gives the bucket index directly.
          weekly: [
            { $match: { completedAt: { $gte: historyStart } } },
            {
              $group: {
                _id: {
                  $floor: {
                    $divide: [{ $subtract: ['$completedAt', historyStart] }, WEEK_MS],
                  },
                },
                plays: { $sum: 1 },
                games: { $addToSet: '$game' },
              },
            },
          ],
        },
      },
    ]);

    const facet = agg[0] || {};
    const totals = facet.totals?.[0] || { plays: 0, games: [], lastPlayedAt: null, firstPlayedAt: null };
    const thisWeek = facet.thisWeek?.[0] || { plays: 0, games: [] };

    // Fill every one of the 8 buckets, including empty weeks, so the chart has a
    // continuous axis instead of collapsing gaps.
    const byIndex = new Map((facet.weekly || []).map((w) => [w._id, w]));
    const weeks = [];
    for (let i = 0; i < WEEKS; i += 1) {
      const start = new Date(historyStart.getTime() + i * WEEK_MS);
      const bucket = byIndex.get(i);
      weeks.push({
        start: start.toISOString(),
        end: new Date(start.getTime() + WEEK_MS).toISOString(),
        plays: bucket?.plays ?? 0,
        games: bucket?.games?.length ?? 0,
        current: i === WEEKS - 1,
      });
    }

    const perGame = (facet.perGame || []).map((g) => ({
      game: g._id,
      plays: g.plays,
      avgMistakes: g.avgMistakes ?? 0,
      avgStreak: g.avgStreak ?? 0,
      bestStreak: g.bestStreak ?? 0,
      totalMistakes: g.totalMistakes ?? 0,
      lastPlayedAt: g.lastPlayedAt,
    }));

    res.json({
      identity: resolved.identity,
      weekStart: weekStart.toISOString(),
      total: {
        plays: totals.plays ?? 0,
        games: totals.games?.length ?? 0,
        lastPlayedAt: totals.lastPlayedAt ?? null,
        firstPlayedAt: totals.firstPlayedAt ?? null,
      },
      thisWeek: {
        plays: thisWeek.plays ?? 0,
        games: thisWeek.games?.length ?? 0,
      },
      weeks,
      perGame,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load student stats' });
  }
});

// Public — validates a student login code and returns the student's info
// plus their class details so the frontend can auto-log them in.
app.get('/api/student-login/:code', async (req, res) => {
  try {
    const code = (req.params.code || '').toString().trim().toUpperCase();

    if (!code || code.length !== 6) {
      return res.status(400).json({ error: 'Invalid student code' });
    }

    // `deletedAt: null` — a soft-removed student must not be able to log in
    // with the code they still carry; that is the whole point of removing them.
    const student = await Student.findOne({ code, deletedAt: null })
      .select('studentId fullName nickname group code classId -_id')
      .lean();

    if (!student) {
      return res.status(404).json({ error: 'Student code not found' });
    }

    const classInfo = await ClassInfo.findOne({ classId: student.classId })
      .select('classId className classType -_id')
      .lean();

    if (!classInfo) {
      return res.status(500).json({ error: 'Class not found for this student' });
    }

    res.json({ student, classInfo });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not validate student code' });
  }
});

async function classIdFromRequest(req) {
  const classId = (req.query.classId || req.body?.classId || '')
    .toString()
    .trim();
  return (await isKnownClass(classId)) ? classId : null;
}

async function teacherFromRequest(req) {
  return lookupTeacher(req.query.teacherCode || req.body?.teacherCode);
}

async function requireTeacher(req, res) {
  const teacher = await teacherFromRequest(req);
  if (!teacher) {
    res.status(401).json({ error: 'Invalid or missing teacher code' });
    return null;
  }
  return teacher;
}

// Stricter than requireTeacher — additionally checks that the teacher's
// role is 'admin'. Used to gate all GameAccess write routes (order, lock/
// unlock, shiny, shop add/remove). Only admins can mutate game config.
async function requireAdmin(req, res) {
  const teacher = await requireTeacher(req, res);
  if (!teacher) return null;
  if (teacher.role !== 'admin') {
    res.status(403).json({ error: 'Admins only' });
    return null;
  }
  return teacher;
}

async function requireClass(req, res) {
  const classId = await classIdFromRequest(req);
  if (!classId) {
    res.status(400).json({ error: 'A valid classId is required' });
    return null;
  }
  return classId;
}

// Applies any scheduled unlock whose time has passed. Run lazily on every read
// so a schedule still fires even if the server slept through the exact minute
// (Render cold-starts, no cron in this app). Idempotent: the filter only
// matches rows that are still locked with a due time, so a repeat call is a
// no-op rather than a re-unlock.
// Tracks, per class, the soonest unlock time we know is still pending, so
// resolveDueUnlocks() can skip its write while a schedule is comfortably in
// the future — the overwhelmingly common case.
//
// Module-scope and therefore per-process: Render may run more than one
// instance. This is a cache for SKIPPING WORK, never a source of truth.
// getGameAccessRows() re-reads from Mongo on every request regardless, and the
// guard below re-sweeps at least every 30 s, so a stale entry can only cost an
// unnecessary (idempotent) sweep — never correctness.
const pendingUnlockCache = new Map(); // classId -> soonest pending unlockAt (ms)
const UNLOCK_SWEEP_INTERVAL_MS = 30_000;

async function resolveDueUnlocks(classId) {
  const now = Date.now();
  const cachedSoonest = pendingUnlockCache.get(classId);

  // Fast path — skip the UPDATE entirely when the soonest pending unlock is
  // comfortably in the future. This is the path taken on virtually every
  // homepage load, and it removes a write query from the hottest read path.
  if (
    cachedSoonest !== undefined &&
    cachedSoonest !== null &&
    cachedSoonest > now + UNLOCK_SWEEP_INTERVAL_MS
  ) {
    return;
  }

  // $ne:null is required — in BSON ordering null sorts below Date, so a bare
  // $lte would match every unscheduled (null) row.
  const result = await GameAccess.updateMany(
    {
      classId,
      added: true,
      unlocked: false,
      unlockAt: { $ne: null, $lte: new Date() },
    },
    { $set: { unlocked: true, unlockAt: null, updatedAt: new Date() } }
  );

  // Refresh the cache from the rows we just swept, but only when something
  // actually changed — otherwise getGameAccessRows() will set it from the rows
  // it is already loading, with no extra query.
  if (result.modifiedCount > 0) {
    const next = await GameAccess.findOne({
      classId,
      added: true,
      unlocked: false,
      unlockAt: { $ne: null },
    })
      .sort({ unlockAt: 1 })
      .select('unlockAt')
      .lean();
    pendingUnlockCache.set(classId, next ? new Date(next.unlockAt).getTime() : null);
  } else if (cachedSoonest === undefined) {
    // First sweep for this class with nothing due — record that, so the next
    // read can take the fast path instead of sweeping again.
    pendingUnlockCache.set(classId, null);
  }
}

// Invalidates the cached pending unlock for a class after ANY write that could
// change it (schedule set, unlock, lock, catalogue add/remove). Without this a
// newly scheduled game could sit behind a stale "nothing due" cache entry.
function invalidateUnlockCache(classId) {
  pendingUnlockCache.delete(classId);
}

// Returns the game arrangement for a given classId. Uses .lean() for
// performance — plain objects, no Mongoose document overhead.
async function getGameAccessRows(classId) {
  await resolveDueUnlocks(classId);

  // No hardcoded game-key allowlist — the frontend GAME_CATALOG already
  // filters to known games, and the DB is the source of truth for what has
  // been added to a class. New games work with zero server edits.
  const docs = await GameAccess.find({ classId, added: true }).lean();

  // Keep the skip-guard accurate using rows we already had to load, so the
  // next read of this class can take the fast path in resolveDueUnlocks().
  const nowMs = Date.now();
  const futureUnlocks = docs
    .filter((doc) => !doc.unlocked && doc.unlockAt && new Date(doc.unlockAt).getTime() > nowMs)
    .map((doc) => new Date(doc.unlockAt).getTime());
  pendingUnlockCache.set(classId, futureUnlocks.length ? Math.min(...futureUnlocks) : null);

  return docs
    .map((doc) => ({
      gameKey: doc.gameKey,
      unlocked: Boolean(doc.unlocked),
      shiny: Boolean(doc.shiny),
      // Legacy rows predate the two-list split and carry no `list`; reading a
      // missing value as 'main' keeps every existing class exactly as it was
      // without a migration or a write.
      list: doc.list === 'secondary' ? 'secondary' : 'main',
      order: Number.isInteger(doc.order) ? doc.order : 0,
      // Only a still-pending schedule is meaningful to the client; an
      // already-unlocked row is reported with unlockAt:null so the countdown
      // UI can never latch onto a time that has already passed.
      unlockAt: doc.unlockAt ? new Date(doc.unlockAt).toISOString() : null,
      updatedBy: doc.updatedBy,
      updatedAt: doc.updatedAt,
    }))
    .sort(
      (a, b) =>
        a.order - b.order ||
        a.gameKey.localeCompare(b.gameKey, undefined, { numeric: true })
    );
}

// Admins may act on any class; a teacher only on their own. Used by the
// class-scoped game-access, student, and merge write endpoints.
async function requireClassAccess(req, res, classId) {
  const actor = await requireTeacher(req, res);
  if (!actor) return null;
  if (actor.role === 'admin') return actor;
  if (actor.classId !== classId) {
    res.status(403).json({ error: 'You can only manage your own class' });
    return null;
  }
  return actor;
}

// ---------------------------------------------------------------------------
// Global code namespace
// ---------------------------------------------------------------------------
// Teacher, class, student and admin codes all share ONE namespace: a code in
// any bucket must never equal a code in another bucket, and duplicates within
// a bucket are rejected by each collection's own unique index. MongoDB cannot
// enforce uniqueness across collections, so every create/update that changes a
// code must call findCodeOwner() and reject when it returns a reason.
// The single admin credential is supplied by the environment so no secret is
// committed to the repo. Set ADMIN_CODE (and optionally ADMIN_NAME) in the
// deploy/host env. When unset, the admin bootstrap is skipped and the app is
// still fully runnable — an existing admin row in the DB keeps working.
const ADMIN_CODE = (process.env.ADMIN_CODE || '').toString().trim();
const ADMIN_NAME = (process.env.ADMIN_NAME || 'Admin').toString().trim();

// Returns a conflict reason string when `code` is already taken, or null when
// it's free. `exclude` lets an edit re-save its own code without tripping a
// false self-conflict.
async function findCodeOwner(code, exclude = {}) {
  const normalized = (code || '').toString().trim();
  if (!normalized) return null;

  const [teacher, classroom, student] = await Promise.all([
    Teacher.findOne({
      code: normalized,
      ...(exclude.teacherId ? { _id: { $ne: exclude.teacherId } } : {}),
    })
      .select('_id')
      .lean(),
    ClassInfo.findOne({
      classCode: normalized,
      ...(exclude.classId ? { classId: { $ne: exclude.classId } } : {}),
    })
      .select('_id')
      .lean(),
    Student.findOne({
      code: normalized.toUpperCase(),
      ...(exclude.studentId ? { studentId: { $ne: exclude.studentId } } : {}),
    })
      .select('_id')
      .lean(),
  ]);

  // The admin code is itself a Teacher document, so it's checked first to give
  // callers a distinct 'conflicts-with-admin' reason rather than 'duplicate-teacher'.
  if (ADMIN_CODE && normalized === ADMIN_CODE) {
    const isSelf =
      exclude.teacherId &&
      teacher &&
      String(teacher._id) === String(exclude.teacherId);
    return isSelf ? null : 'conflicts-with-admin';
  }
  if (teacher) return 'duplicate-teacher';
  if (classroom) return 'duplicate-class';
  if (student) return 'duplicate-student';
  return null;
}

// Generates a short uppercase class code that doesn't collide with anything in
// the namespace. Used only to backfill legacy classes that lack a classCode.
async function generateClassCode() {
  const CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let attempt = 0; attempt < 20; attempt++) {
    let code = 'C';
    for (let i = 0; i < 5; i++) {
      code += CHARS[Math.floor(Math.random() * CHARS.length)];
    }
    if (!(await findCodeOwner(code))) return code;
  }
  // Extremely unlikely — fall back to a timestamp-suffixed code.
  return `C${Date.now().toString(36).toUpperCase()}`;
}

// Read endpoint — used by the homepage, game gates, and the teacher/admin
// panel. Reads by classId. Players omit teacherCode; the panel supplies it and
// we then require admin-or-owner so a teacher can only read their own class.
app.get('/api/game-access', async (req, res) => {
  try {
    const classId = (req.query.classId || '').toString().trim();
    if (!classId) {
      return res.status(400).json({ error: 'A valid classId is required' });
    }
    if (!(await isKnownClass(classId))) {
      return res.status(400).json({ error: 'Class not found' });
    }

    // Only enforce ownership when a credential is actually presented, so the
    // public player read path stays credential-free.
    if (req.query.teacherCode || req.body?.teacherCode) {
      const actor = await requireClassAccess(req, res, classId);
      if (!actor) return;
    }

    res.json(await getGameAccessRows(classId));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load game access' });
  }
});

// Admin OR own-class teacher: saves the complete game order for one list of a
// classId. The optional `list` (default 'main') scopes the operation to that
// shelf, so reordering the previous-games list can never disturb the main one.
// Must stay above /api/game-access/:gameKey.
app.put('/api/game-access/order', async (req, res) => {
  try {
    const { gameKeys } = req.body;
    const classId = (req.body.classId || '').toString().trim();
    if (!classId) {
      return res.status(400).json({ error: 'A valid classId is required' });
    }
    const actor = await requireClassAccess(req, res, classId);
    if (!actor) return;

    const list = parseGameList(req.body.list);
    if (!list) {
      return res.status(400).json({ error: `list must be one of: ${GAME_LISTS.join(', ')}` });
    }

    const addedKeys = await GameAccess.distinct('gameKey', {
      classId,
      added: true,
      list,
    });

    const validList =
      Array.isArray(gameKeys) &&
      gameKeys.length === addedKeys.length &&
      new Set(gameKeys).size === addedKeys.length &&
      gameKeys.every((key) => addedKeys.includes(key));

    if (!validList) {
      return res.status(400).json({
        error:
          'gameKeys must contain every game currently added to this list exactly once',
      });
    }

    const updatedAt = new Date();

    await GameAccess.bulkWrite(
      gameKeys.map((gameKey, order) => ({
        updateOne: {
          filter: { classId, gameKey, added: true, list },
          update: {
            $set: {
              order,
              updatedBy: actor.name,
              updatedAt,
            },
          },
          upsert: false,
        },
      }))
    );

    res.json({
      ok: true,
      rows: await getGameAccessRows(classId),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not save game order' });
  }
});

// Admin OR own-class teacher: adds a game from the shop for a class. Re-adding
// a removed game places it at the end and starts it locked. The optional `list`
// in the body chooses which shelf it lands on (default 'main').
app.post('/api/game-access/:gameKey', async (req, res) => {
  try {
    const { gameKey } = req.params;
    const classId = (req.body.classId || '').toString().trim();
    if (!classId) {
      return res.status(400).json({ error: 'A valid classId is required' });
    }
    const actor = await requireClassAccess(req, res, classId);
    if (!actor) return;

    if (!GAME_KEY_RE.test(gameKey)) {
      return res.status(400).json({ error: `Invalid gameKey: "${gameKey}"` });
    }

    const list = parseGameList(req.body.list);
    if (!list) {
      return res.status(400).json({ error: `list must be one of: ${GAME_LISTS.join(', ')}` });
    }

    // Order is per-list, so a new secondary game does not push the main list's
    // numbering around (and vice versa).
    const lastAddedGame = await GameAccess.findOne({
      classId,
      added: true,
      list,
    })
      .sort({ order: -1 })
      .select('order')
      .lean();

    const order = Number.isFinite(lastAddedGame?.order)
      ? lastAddedGame.order + 1
      : 0;

    await GameAccess.findOneAndUpdate(
      { classId, gameKey },
      {
        $set: {
          added: true,
          unlocked: false,
          shiny: false,
          list,
          order,
          // A re-added game starts clean, so any schedule left over from its
          // previous life in the class is discarded.
          unlockAt: null,
          updatedBy: actor.name,
          updatedAt: new Date(),
        },
        $setOnInsert: { classId },
      },
      { upsert: true, new: true }
    );

    // Adding a game changes what could be scheduled, so the skip-guard must
    // not keep serving a stale "nothing pending" answer for this class.
    invalidateUnlockCache(classId);
    res.status(201).json({ ok: true, rows: await getGameAccessRows(classId) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not add game to class' });
  }
});

// Admin OR own-class teacher: removes a game from a class (soft-delete —
// sets added:false).
app.delete('/api/game-access/:gameKey', async (req, res) => {
  try {
    const { gameKey } = req.params;
    const classId = (req.body.classId || '').toString().trim();
    if (!classId) {
      return res.status(400).json({ error: 'A valid classId is required' });
    }
    const actor = await requireClassAccess(req, res, classId);
    if (!actor) return;

    if (!GAME_KEY_RE.test(gameKey)) {
      return res.status(400).json({ error: `Invalid gameKey: "${gameKey}"` });
    }

    const doc = await GameAccess.findOneAndUpdate(
      { classId, gameKey, added: true },
      {
        $set: {
          added: false,
          unlocked: false,
          shiny: false,
          // Removing the game removes its pending unlock with it; a removed
          // game must not surface in the students' countdown.
          unlockAt: null,
          updatedBy: actor.name,
          updatedAt: new Date(),
        },
      },
      { new: true }
    );

    if (!doc) return res.status(404).json({ error: 'This game is not in the class' });
    invalidateUnlockCache(classId);
    res.json({ ok: true, rows: await getGameAccessRows(classId) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not remove game from class' });
  }
});

// Admin OR own-class teacher: marks one game as featured/shiny.
// Must stay above /api/game-access/:gameKey.
app.put('/api/game-access/:gameKey/shiny', async (req, res) => {
  try {
    const { gameKey } = req.params;
    const { shiny } = req.body;
    const classId = (req.body.classId || '').toString().trim();
    if (!classId) {
      return res.status(400).json({ error: 'A valid classId is required' });
    }
    const actor = await requireClassAccess(req, res, classId);
    if (!actor) return;

    if (!GAME_KEY_RE.test(gameKey)) {
      return res.status(400).json({ error: `Invalid gameKey: "${gameKey}"` });
    }
    if (typeof shiny !== 'boolean') {
      return res.status(400).json({ error: 'shiny must be true or false' });
    }

    const doc = await GameAccess.findOneAndUpdate(
      { classId, gameKey, added: true },
      {
        $set: {
          shiny,
          updatedBy: actor.name,
          updatedAt: new Date(),
        },
      },
      { new: true }
    );

    if (!doc) return res.status(404).json({ error: 'Add this game to the class first' });

    res.json({
      ok: true,
      gameKey: doc.gameKey,
      shiny: doc.shiny,
      updatedBy: doc.updatedBy,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not update shiny game setting' });
  }
});

// Admin OR own-class teacher: moves an already-added game between the main and
// previous-games lists. Separate from the add/remove endpoints because moving a
// game is neither: it keeps its lock/featured state and its schedule, and only
// changes which shelf it appears on.
//
// The order is re-assigned per list (appended to the destination, the source
// list is left with a gap that is harmless because order is only ever compared
// within a list). Writes through immediately rather than waiting for a
// reorder save, so the panel never shows a game on the old shelf.
//
// Must stay above /api/game-access/:gameKey (route order).
app.put('/api/game-access/:gameKey/list', async (req, res) => {
  try {
    const { gameKey } = req.params;
    const classId = (req.body.classId || '').toString().trim();
    if (!classId) {
      return res.status(400).json({ error: 'A valid classId is required' });
    }
    const actor = await requireClassAccess(req, res, classId);
    if (!actor) return;

    if (!GAME_KEY_RE.test(gameKey)) {
      return res.status(400).json({ error: `Invalid gameKey: "${gameKey}"` });
    }

    const list = parseGameList(req.body.list);
    if (!list) {
      return res.status(400).json({ error: `list must be one of: ${GAME_LISTS.join(', ')}` });
    }

    const lastOnTarget = await GameAccess.findOne({ classId, added: true, list })
      .sort({ order: -1 })
      .select('order')
      .lean();

    const order = Number.isFinite(lastOnTarget?.order) ? lastOnTarget.order + 1 : 0;

    const doc = await GameAccess.findOneAndUpdate(
      { classId, gameKey, added: true },
      { $set: { list, order, updatedBy: actor.name, updatedAt: new Date() } },
      { new: true }
    );

    if (!doc) return res.status(404).json({ error: 'Add this game to the class first' });

    // A list move can change which games are visible/pending, so the unlock
    // skip-guard must not keep a stale answer for this class.
    invalidateUnlockCache(classId);
    res.json({ ok: true, rows: await getGameAccessRows(classId) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not move this game to another list' });
  }
});

// Admin OR own-class teacher: schedules a locked game to unlock at a future
// time, or cancels an existing schedule.
//
// PUT with `unlockAt: null` (or '') CANCELS the pending schedule: it clears the
// field and leaves the game exactly as locked as it was. This is deliberately
// not expressible as a "past time" — a past time is rejected below, and before
// cancel existed the only way to remove a schedule was to unlock the game early,
// which is a different (and destructive) intent.
//
// Scheduling an unlocked game is rejected — there is nothing left to wait for,
// and the panel hides the control in that state anyway.
// Must stay above /api/game-access/:gameKey by convention with its siblings.
app.put('/api/game-access/:gameKey/schedule', async (req, res) => {
  try {
    const { gameKey } = req.params;
    const { unlockAt } = req.body;
    const classId = (req.body.classId || '').toString().trim();
    if (!classId) {
      return res.status(400).json({ error: 'A valid classId is required' });
    }
    const actor = await requireClassAccess(req, res, classId);
    if (!actor) return;

    if (!GAME_KEY_RE.test(gameKey)) {
      return res.status(400).json({ error: `Invalid gameKey: "${gameKey}"` });
    }

    // Explicit cancel. `null`/undefined/'' all read as "clear it", so the
    // frontend can send whichever is natural without the server caring.
    const isCancel = unlockAt === null || unlockAt === undefined || unlockAt === '';

    if (isCancel) {
      // Scoped to `unlockAt: { $ne: null }` so a cancel is a no-op (404) rather
      // than a silent write on a game that was never scheduled — that also
      // keeps `updatedBy`/`updatedAt` meaningful.
      const cleared = await GameAccess.findOneAndUpdate(
        { classId, gameKey, added: true, unlocked: false, unlockAt: { $ne: null } },
        {
          $set: { unlockAt: null, updatedBy: actor.name, updatedAt: new Date() },
        },
        { new: true }
      );

      if (!cleared) {
        return res.status(404).json({ error: 'This game has no scheduled unlock' });
      }

      invalidateUnlockCache(classId);
      return res.json({ ok: true, rows: await getGameAccessRows(classId) });
    }

    const when = new Date(unlockAt);
    if (Number.isNaN(when.getTime())) {
      return res.status(400).json({ error: 'A valid unlock time is required' });
    }
    // A past time would mean the countdown never shows and the next read
    // silently unlocks — reject it so the teacher fixes the input instead.
    if (when.getTime() <= Date.now()) {
      return res.status(400).json({ error: 'Pick a time in the future' });
    }

    const doc = await GameAccess.findOneAndUpdate(
      { classId, gameKey, added: true, unlocked: false },
      {
        $set: {
          unlockAt: when,
          updatedBy: actor.name,
          updatedAt: new Date(),
        },
      },
      { new: true }
    );

    if (!doc) {
      return res.status(409).json({
        error: 'Only a locked game can be scheduled to unlock',
      });
    }

    invalidateUnlockCache(classId);
    res.json({ ok: true, rows: await getGameAccessRows(classId) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not schedule this unlock' });
  }
});

// Admin OR own-class teacher: locks or unlocks one game for a class.
app.put('/api/game-access/:gameKey', async (req, res) => {
  try {
    const { gameKey } = req.params;
    const { unlocked } = req.body;
    const classId = (req.body.classId || '').toString().trim();
    if (!classId) {
      return res.status(400).json({ error: 'A valid classId is required' });
    }
    const actor = await requireClassAccess(req, res, classId);
    if (!actor) return;

    if (!GAME_KEY_RE.test(gameKey)) {
      return res.status(400).json({ error: `Invalid gameKey: "${gameKey}"` });
    }
    if (typeof unlocked !== 'boolean') {
      return res.status(400).json({ error: 'unlocked must be true or false' });
    }

    const update = {
      unlocked,
      updatedBy: actor.name,
      updatedAt: new Date(),
    };
    // Unlocking early scraps the pending schedule — the teacher just did the
    // thing the schedule was going to do, so waiting on it would be wrong.
    // Locking leaves any schedule alone.
    if (unlocked) update.unlockAt = null;

    const doc = await GameAccess.findOneAndUpdate(
      { classId, gameKey, added: true },
      { $set: update },
      { new: true }
    );

    if (!doc) return res.status(404).json({ error: 'Add this game to the class first' });

    // Lock/unlock state decides whether an unlock is still pending — most
    // importantly, an early unlock clears the schedule.
    invalidateUnlockCache(classId);

    res.json({
      ok: true,
      gameKey: doc.gameKey,
      unlocked: doc.unlocked,
      shiny: Boolean(doc.shiny),
      order: doc.order,
      unlockAt: doc.unlockAt ? new Date(doc.unlockAt).toISOString() : null,
      updatedBy: doc.updatedBy,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not update game access' });
  }
});

// ---------------------------------------------------------------------------
// Shared identity helpers
// ---------------------------------------------------------------------------

// Walks Student.mergedInto links to the ultimate primary so callers never see a
// merge chain. Falls back to the record itself if a link is broken/missing.
async function resolvePrimaryStudent(student, depth = 0) {
  if (!student || !student.mergedInto || depth > 10) return student;
  const parent = await Student.findById(student.mergedInto).lean();
  if (!parent) return student;
  return resolvePrimaryStudent(parent, depth + 1);
}

// A removed student's play history is hidden too, so the identity doesn't
// linger as a name-only "light" entry in the roster — names are the identity
// key, and leaving the sessions visible is why the row used to reappear.
//
// This SOFT-deletes (`deletedAt`) rather than removing rows, so the whole
// removal is reversible; the permanent-delete endpoint is what finally drops
// them. Scoped by name within the class so an unrelated player who happens to
// share a name is handled consistently with how the roster resolves identities.
async function softDeleteStudentPlaySessions(classId, student, actorCode) {
  const names = [student?.nickname, student?.fullName]
    .map((n) => (n || '').toString().trim())
    .filter(Boolean);
  if (names.length === 0) return 0;
  const result = await PlaySession.updateMany(
    // `deletedAt: null` avoids re-stamping a row that an earlier removal
    // already hid — otherwise that older undo would no longer restore it.
    { classId, deletedAt: null, playerName: { $in: names } },
    { $set: { deletedAt: new Date(), deletedBy: actorCode || null } }
  );
  return result.modifiedCount || 0;
}

async function restoreStudentPlaySessions(classId, student) {
  const names = [student?.nickname, student?.fullName]
    .map((n) => (n || '').toString().trim())
    .filter(Boolean);
  if (names.length === 0) return 0;
  const result = await PlaySession.updateMany(
    { classId, playerName: { $in: names }, deletedAt: { $ne: null } },
    { $set: { deletedAt: null, deletedBy: null } }
  );
  return result.modifiedCount || 0;
}

// Every query that reports on players must ignore removed ones. Applied to
// stats, summary, plays and the leaderboards so a removed student disappears
// from every view at once and reappears identically when restored.
// `deletedAt: null` also matches documents missing the field, so legacy rows
// need no migration.
const NOT_DELETED = { deletedAt: null };

// The class-identity payload shared by every login mode.
function classInfoPayload(classroom) {
  return {
    classId: classroom.classId,
    className: classroom.className,
    classAlias: classroom.classAlias || classroom.className,
    // Included so a caller that round-trips this payload back into an edit form
    // doesn't blank the year. GET /api/classes/:classId has always returned it;
    // this shared payload used to omit it, which quietly dropped it.
    classYear: classroom.classYear || null,
    classCode: classroom.classCode || null,
    classType: classroom.classType || 'k1',
    isPublic: Boolean(classroom.isPublic),
    image: classroom.image || null,
  };
}

// ---------------------------------------------------------------------------
// System config (maintenance mode). Reads are public so the frontend gate can
// poll them; writes are admin-only.
// ---------------------------------------------------------------------------
app.get('/api/system/config', async (_req, res) => {
  try {
    const doc = await SystemConfig.findById('system').lean();
    res.json({
      maintenanceMode: Boolean(doc?.maintenanceMode),
      maintenanceMessage: doc?.maintenanceMessage || '',
      maintenanceEndsAt: doc?.maintenanceEndsAt || null,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load system config' });
  }
});

app.patch('/api/system/config', async (req, res) => {
  try {
    const admin = await requireAdmin(req, res);
    if (!admin) return;

    const update = { updatedAt: new Date(), updatedBy: admin.name };
    if (typeof req.body.maintenanceMode === 'boolean') {
      update.maintenanceMode = req.body.maintenanceMode;
    }
    if (typeof req.body.maintenanceMessage === 'string') {
      update.maintenanceMessage = req.body.maintenanceMessage.slice(0, 300);
    }
    if ('maintenanceEndsAt' in req.body) {
      update.maintenanceEndsAt = req.body.maintenanceEndsAt
        ? new Date(req.body.maintenanceEndsAt)
        : null;
    }

    const doc = await SystemConfig.findByIdAndUpdate(
      'system',
      { $set: update, $setOnInsert: { _id: 'system' } },
      { upsert: true, new: true }
    ).lean();

    res.json({
      maintenanceMode: Boolean(doc.maintenanceMode),
      maintenanceMessage: doc.maintenanceMessage || '',
      maintenanceEndsAt: doc.maintenanceEndsAt || null,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not update system config' });
  }
});

// ---------------------------------------------------------------------------
// Feedback — emailed to the team via Resend.
//
// Deliberately unauthenticated, like /api/plays: feedback has to keep working
// when a session is half-broken, which is exactly when someone is most likely
// to write in. Abuse is handled with a honeypot plus a per-IP rate limit
// instead of an auth check.
// ---------------------------------------------------------------------------

const FEEDBACK_WINDOW_MS = 10 * 60 * 1000;
const FEEDBACK_MAX_PER_WINDOW = 5;
const FEEDBACK_MESSAGE_MAX = 1200;

// ip -> { count, resetAt }. In-memory on purpose: losing the buckets on a
// restart is a non-event for feedback, and this avoids a store round-trip or an
// extra dependency for a single low-traffic endpoint.
const feedbackHits = new Map();

// Sweep expired buckets so a long-lived process can't leak one entry per
// visitor IP. Unref'd so this timer never keeps the process alive on its own.
const feedbackSweep = setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of feedbackHits) {
    if (entry.resetAt <= now) feedbackHits.delete(ip);
  }
}, FEEDBACK_WINDOW_MS);
if (typeof feedbackSweep.unref === 'function') feedbackSweep.unref();

function feedbackRateLimited(ip) {
  const now = Date.now();
  const entry = feedbackHits.get(ip);

  if (!entry || entry.resetAt <= now) {
    feedbackHits.set(ip, { count: 1, resetAt: now + FEEDBACK_WINDOW_MS });
    return false;
  }

  entry.count += 1;
  return entry.count > FEEDBACK_MAX_PER_WINDOW;
}

// Behind Render's proxy the client address is the first hop in
// x-forwarded-for; req.ip is the fallback for direct and local calls.
function clientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    return forwarded.split(',')[0].trim();
  }
  return req.ip || 'unknown';
}

function escapeHtml(value) {
  // The entities below are written as \u0026-escaped literals deliberately.
  // Spelling them out as plain "&"-style text risks an editor or tooling
  // decoding them back to bare "&", which silently turns this into a no-op —
  // exactly the failure this function exists to prevent.
  return String(value ?? '')
    .replace(/&/g, '\u0026amp;')
    .replace(/</g, '\u0026lt;')
    .replace(/>/g, '\u0026gt;')
    .replace(/"/g, '\u0026quot;')
    .replace(/'/g, '\u0026#39;');
}

// Collapses newlines so nothing a user typed can inject extra mail headers
// (a subject line is a header, and a stray \n there is header injection).
function oneLine(value) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
}

// Built lazily so a missing key surfaces as a clear 500 on the request that
// needs it, rather than crashing the process at boot.
let resendClient = null;
function getResendClient() {
  if (!resendClient) {
    const key = process.env.RESEND_API_KEY;
    if (!key) return null;
    resendClient = new Resend(key);
  }
  return resendClient;
}

// Comma-separated so adding or removing a recipient is an environment change on
// the host rather than a code change and a redeploy.
const FEEDBACK_TO = (
  process.env.FEEDBACK_TO_EMAIL || 'zisankhanchowdhury@gmail.com'
)
  .split(',')
  .map((address) => address.trim())
  .filter(Boolean);
const FEEDBACK_FROM =
  process.env.FEEDBACK_FROM_EMAIL || 'EZ Wonders <onboarding@resend.dev>';

// Announced once at boot, not only when someone submits. A missing key is a
// deployment mistake, and the deploy log is where it should be noticed — not in
// a user-facing 500 days later.
if (!process.env.RESEND_API_KEY) {
  console.warn(
    'Feedback: RESEND_API_KEY is not set. POST /api/feedback will answer 500 ' +
      'until it is configured in this environment.'
  );
}

app.post('/api/feedback', feedbackLimiter, async (req, res) => {
  try {
    const body = req.body || {};

    // Honeypot. Answers 200 so a bot gets no signal that it was dropped — a
    // 4xx would only teach it to retry differently.
    if ((body.botField || '').toString().trim()) {
      return res.json({ ok: true });
    }

    const message = (body.message || '').toString().trim();
    if (!message) {
      return res.status(400).json({ error: 'A message is required' });
    }
    if (message.length > FEEDBACK_MESSAGE_MAX) {
      return res.status(400).json({ error: 'That message is too long' });
    }

    const ip = clientIp(req);
    if (feedbackRateLimited(ip)) {
      return res
        .status(429)
        .json({ error: 'Too many messages sent. Please try again a bit later.' });
    }

    const resend = getResendClient();
    if (!resend) {
      console.error('Feedback: RESEND_API_KEY is not set');
      return res.status(500).json({ error: 'Feedback email is not configured' });
    }

    const trunc = (value, max) => (value || '').toString().slice(0, max);

    const name = trunc(body.name, 80) || '(not signed in)';
    const className = trunc(body.className, 80) || '(no class)';
    const classId = trunc(body.classId, 80);
    const classType = trunc(body.classType, 20);
    const role = trunc(body.role, 20) || 'unknown';
    const page = trunc(body.page, 300);
    const device = trunc(body.device, 300);
    const userAgent = trunc(body.userAgent, 400);
    const clientReportedIp = trunc(body.ip, 60);
    const submittedAt = new Date();

    // Ordered for triage: the human-readable identity first, then the machine
    // context. `—` (not empty) so a thin row still reads as "deliberately blank"
    // rather than looking like a rendering bug.
    const rows = [
      ['Name', name],
      ['Class', className],
      ['Class ID', classId || '—'],
      ['Class type', classType || '—'],
      ['Role', role],
      ['Submitted', submittedAt.toUTCString()],
      ['IP', ip],
      ['Client-reported IP', clientReportedIp || '—'],
      ['Device', device || '—'],
      ['Page', page || '—'],
      ['User agent', userAgent || '—'],
    ];

    // Every value is escaped before it reaches the HTML. This body is built
    // from free text a child typed, so an unescaped "<" would let a message
    // rewrite the email — or inject a link — inside the team's inbox.
    const html = `
      <div style="font-family: system-ui, -apple-system, 'Segoe UI', sans-serif; color: #1e293b; max-width: 640px;">
        <h2 style="margin: 0 0 4px; color: #4338ca;">New EZ Wonders feedback</h2>
        <p style="margin: 0 0 16px; color: #64748b; font-size: 13px;">
          Sent from the feedback button on the games home page.
        </p>
        <div style="padding: 16px; border-radius: 12px; background: #f1f5f9; border-left: 4px solid #6d28d9;">
          <p style="margin: 0; white-space: pre-wrap; font-size: 15px; line-height: 1.6;">${escapeHtml(message)}</p>
        </div>
        <table style="margin-top: 20px; border-collapse: collapse; width: 100%; font-size: 13px;">
          ${rows
            .map(
              ([label, value]) => `<tr>
            <td style="padding: 6px 12px 6px 0; color: #64748b; white-space: nowrap; vertical-align: top;">${escapeHtml(label)}</td>
            <td style="padding: 6px 0; color: #0f172a; word-break: break-word;">${escapeHtml(value)}</td>
          </tr>`
            )
            .join('')}
        </table>
      </div>
    `;

    const subject = oneLine(
      `EZ Wonders feedback — ${name}${className ? ` (${className})` : ''}`
    );

    const textBody = `${message}\n\n---\n${rows
      .map(([label, value]) => `${label}: ${value || ''}`)
      .join('\n')}`;

    // One email per recipient, rather than handing Resend the whole array at
    // once. Resend's shared `onboarding@resend.dev` sender only permits
    // delivery to the account owner's own address, so a single disallowed
    // recipient would otherwise fail the entire submission and break the form
    // for everybody — including the addresses that would have worked. This way
    // a partial failure still reaches whoever is reachable, and the bad address
    // shows up in the logs instead of taking the feature down.
    const results = await Promise.all(
      FEEDBACK_TO.map(async (address) => {
        const { error } = await resend.emails.send({
          from: FEEDBACK_FROM,
          to: address,
          subject,
          html,
          // Plain-text twin: readable where HTML is blocked, and it is what
          // inbox previews fall back to when they only read text/plain.
          text: textBody,
        });

        // The SDK reports failures in the payload rather than throwing, so this
        // has to be checked explicitly — otherwise a rejected send looks like
        // a success.
        if (error) {
          console.error(
            `Feedback: Resend rejected the send to ${address}:`,
            error
          );
          return false;
        }
        return true;
      })
    );

    const delivered = results.filter(Boolean).length;

    // Only a total failure is an error for the sender. Anything less means at
    // least one inbox has it, and the console has the details of the rest.
    if (delivered === 0) {
      return res.status(502).json({ error: 'Could not send feedback email' });
    }

    // The counts go back to the client on purpose. A 200 here only means "at
    // least one inbox accepted it", so without this a rejected recipient fails
    // completely silently — and a sender address that isn't verified (Resend
    // refuses every recipient except the account owner's until then) is exactly
    // the mistake this needs to be visible for.
    res.json({ ok: true, delivered, recipients: FEEDBACK_TO.length });
  } catch (err) {
    console.error('Feedback route failed:', err);
    res.status(500).json({ error: 'Could not send feedback' });
  }
});

// ---------------------------------------------------------------------------
// Code namespace check + polymorphic lookup (v2)
// ---------------------------------------------------------------------------

// Encapsulates findCodeOwner() for the UI's live "code available" indicators.
// The create/update endpoints still hard-reject duplicates regardless.
app.post('/api/codes/check', async (req, res) => {
  try {
    const code = (req.body.code || '').toString().trim();
    if (!code) return res.status(400).json({ error: 'code is required' });
    const reason = await findCodeOwner(code, {
      teacherId: req.body.excludeTeacherId,
      classId: req.body.excludeClassId,
      studentId: req.body.excludeStudentId,
    });
    res.json(reason ? { available: false, reason } : { available: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not check code' });
  }
});

// Classifies a code into exactly one identity kind so the login flow can branch.
app.post('/api/code-lookup', codeLookupLimiter, async (req, res) => {
  try {
    const code = (req.body.code || '').toString().trim();
    if (!code) return res.status(400).json({ error: 'code is required' });

    // 1. The single global admin code (only when configured via env).
    if (ADMIN_CODE && code === ADMIN_CODE) {
      return res.json({ kind: 'adminCode', name: ADMIN_NAME, role: 'admin' });
    }

    // 2. Teacher code. Deactivated teachers are excluded — same rule as
    // lookupTeacher(), so a code the admin removed cannot still be classified
    // as a valid teacher identity here. If it falls through it simply matches
    // nothing else (the namespace forbids a code living in two buckets) and the
    // caller reports an unrecognised code.
    const teacher = await Teacher.findOne({ code, active: { $ne: false } }).lean();
    if (teacher) {
      const classInfo = teacher.classId
        ? await ClassInfo.findOne({ classId: teacher.classId }).lean()
        : null;
      return res.json({
        kind: 'teacherCode',
        name: teacher.name,
        classId: teacher.classId,
        className: classInfo?.className || teacher.classId || null,
        classAlias: classInfo?.classAlias || classInfo?.className || null,
        classCode: classInfo?.classCode || null,
        role: teacher.role || 'teacher',
      });
    }

    // 3. Class code. isPublic decides whether step 2 asks for a name (public)
    //    or a student code (private).
    const classroom = await ClassInfo.findOne({ classCode: code }).lean();
    if (classroom) {
      return res.json({
        kind: 'classCode',
        classId: classroom.classId,
        className: classroom.className,
        classAlias: classroom.classAlias || classroom.className,
        classCode: classroom.classCode,
        isPublic: Boolean(classroom.isPublic),
      });
    }

    // 4. Student code. Resolve any merge chain to the primary identity.
    // A soft-removed student is excluded (and, like a deactivated teacher, the
    // code then matches nothing else because the namespace forbids a code
    // living in two buckets), so removal revokes the login.
    const student = await Student.findOne({
      code: code.toUpperCase(),
      deletedAt: null,
    }).lean();
    if (student) {
      const primary = await resolvePrimaryStudent(student);
      // resolvePrimaryStudent walks the merge chain, which could in principle
      // land on a removed primary; the identity it would hand back must be live.
      if (primary?.deletedAt) {
        return res.status(401).json({ error: 'That code is no longer active' });
      }
      const classInfo = await ClassInfo.findOne({ classId: primary.classId }).lean();
      return res.json({
        kind: 'studentCode',
        studentId: primary.studentId,
        studentName: primary.nickname || primary.fullName,
        classId: primary.classId,
        className: classInfo?.className || primary.classId,
        classAlias: classInfo?.classAlias || classInfo?.className || null,
        classCode: classInfo?.classCode || null,
        mergedInto: student.mergedInto ? String(student.mergedInto) : null,
      });
    }

    return res.status(404).json({ kind: 'invalid', error: 'Code not recognized' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not look up code' });
  }
});

// POST /api/student-login v2 — supports both login modes:
//   mode A: { studentCode }        → rostered/private login
//   mode B: { name, classCode }    → public "light" login
app.post('/api/student-login', loginLimiter, async (req, res) => {
  try {
    const { studentCode, name: rawName, classCode } = req.body;

    if (studentCode) {
      // Removed students cannot log in — see the GET variant above.
      const student = await Student.findOne({
        code: studentCode.toString().trim().toUpperCase(),
        deletedAt: null,
      }).lean();
      if (!student) {
        return res.status(404).json({ error: 'Student code not found' });
      }
      const primary = await resolvePrimaryStudent(student);
      if (primary?.deletedAt) {
        return res.status(401).json({ error: 'That code is no longer active' });
      }
      const classInfo = await ClassInfo.findOne({ classId: primary.classId }).lean();
      if (!classInfo) {
        return res.status(500).json({ error: 'Class not found for this student' });
      }
      return res.json({
        identityKind: 'student-rostered',
        student: {
          studentId: primary.studentId,
          name: primary.nickname || primary.fullName,
          code: student.code,
        },
        classInfo: classInfoPayload(classInfo),
      });
    }

    // mode B — public-class light login.
    const name = (rawName || '').toString().trim().slice(0, 40);
    if (!name) {
      return res.status(400).json({ error: 'A name is required' });
    }
    const classroom = await ClassInfo.findOne({
      classCode: (classCode || '').toString().trim(),
    }).lean();
    if (!classroom) {
      return res.status(404).json({ error: 'Class code not found' });
    }
    if (!classroom.isPublic) {
      return res.status(403).json({
        error: 'This class requires an individual student code',
      });
    }

    // If a roster student already has this exact name, bind the light session
    // to that record so its history groups under one identity (no backfill).
    // Only bind a light session to a LIVE roster student — binding it to a
    // removed one would silently file the play history under an identity the
    // teacher has already taken out of the roster.
    const existing = await Student.findOne({
      classId: classroom.classId,
      deletedAt: null,
      $or: [{ nickname: name }, { fullName: name }],
    }).lean();

    // Resolve the name to its merge primary so a light session for a
    // merged-away variant ("Alyssa Tan") presents — and later logs — as the
    // combined identity. Roster-bound sessions already carry the primary name.
    const canonicalName = existing
      ? existing.nickname || existing.fullName
      : await resolveCanonicalName(classroom.classId, name);

    return res.json({
      identityKind: existing ? 'student-rostered' : 'student-light',
      student: existing
        ? {
            studentId: existing.studentId,
            name: canonicalName,
            code: existing.code,
          }
        : { studentId: null, name: canonicalName, code: null },
      classInfo: classInfoPayload(classroom),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not log in' });
  }
});

// ---------------------------------------------------------------------------
// Trophy weighting (LEADERBOARD ONLY)
// ---------------------------------------------------------------------------
// MIRRORS src/games/trophyPoints.js in the frontend repo. The server cannot
// import from it, so these numbers are duplicated deliberately — change BOTH
// together, or the "+4" badge on a game card will promise something the board
// never pays.
//
//   featured (shiny)  4 per play
//   main list         3 per play
//   previous list     2 per play
//   weekly mission    +5 once, when the child has played 4 different games
//
// TROPHIES ARE A LEADERBOARD CURRENCY ONLY. A play is still ONE play in
// /api/stats, /api/summary, /api/plays and the student detail page — nothing in
// this block may leak into those. Teachers read effort, children compete.
const TROPHY_POINTS = { featured: 4, main: 3, secondary: 2, missionBonus: 5 };

// "Play 4 different games this week". Declared here (not down with the mission
// routes) because the leaderboard routes above it need it when they run.
const WEEKLY_MISSION_TARGET = 4;

// The weight for one play, read from the class's OWN GameAccess row.
//
// SNAPSHOTTED ONTO THE ROW at write time rather than derived at read time. A
// teacher toggling "featured", or moving a game to the previous list, must not
// silently rewrite trophies that were already awarded — a child's score for a
// finished week has to stay what it was when they earned it.
//
// Falls back to the main weight when the client sent no gameKey (an older
// client) or the game is no longer added to the class.
async function trophyPointsForPlay(classId, gameKey) {
  if (!gameKey) return TROPHY_POINTS.main;
  const row = await GameAccess.findOne({ classId, gameKey, added: true })
    .select('shiny list -_id')
    .lean();
  if (!row) return TROPHY_POINTS.main;
  if (row.shiny) return TROPHY_POINTS.featured;
  if (row.list === 'secondary') return TROPHY_POINTS.secondary;
  return TROPHY_POINTS.main;
}

// Aggregation stages that add the one-off mission bonus to a per-player group
// of shape `{ _id, trophies, games }`, turning `trophies` into the final total.
// Used by the live leaderboard, past-winners history and the mission view, so
// all three can never disagree about what a completed mission is worth.
function missionBonusStages() {
  return [
    {
      $addFields: {
        trophies: {
          $add: [
            '$trophies',
            {
              $cond: [
                { $gte: [{ $size: '$games' }, WEEKLY_MISSION_TARGET] },
                TROPHY_POINTS.missionBonus,
                0,
              ],
            },
          ],
        },
      },
    },
  ];
}

// Sum-expression for a play's trophies. Legacy rows written before weighting
// existed have no `trophyPoints`; they are counted at the MAIN weight rather
// than as 1, so old history stays comparable with the new rule.
const TROPHY_SUM = { $ifNull: ['$trophyPoints', TROPHY_POINTS.main] };

// Log one completed play session.
app.post('/api/plays', playsLimiter, async (req, res) => {
  try {
    const {
      game,
      gameKey,
      playerName,
      classId: requestedClassId,
      studentId: requestedStudentId,
      stars,
      totalRounds,
      peakStreak,
      elapsedSeconds,
      mistakes,
      device,
    } = req.body;

    if (!GAME_SLUG_RE.test(game)) {
      return res.status(400).json({ error: `Invalid game slug: "${game}"` });
    }

    // The catalogue key drives this play's trophy weight (featured/main/
    // previous). Optional: an older client, or a slug it could not resolve,
    // sends nothing and the play is weighted as main rather than rejected.
    //
    // NOT validated with GAME_SLUG_RE: catalogue keys are also bare digits
    // ('1'…'16'), which that pattern rejects because it requires a leading
    // letter. This value is only ever used as an equality lookup against the
    // class's own rows, so a plain alphanumeric cap is the right check here.
    const safeGameKey =
      gameKey && /^[a-zA-Z0-9]{1,16}$/.test(String(gameKey))
        ? String(gameKey)
        : null;

    const classId = (await isKnownClass(requestedClassId)) ? requestedClassId : null;
    if (!classId) {
      return res.status(400).json({ error: 'A valid classId is required' });
    }

    // When the caller identifies the student, chase any merge to the primary so
    // the session is stamped with a durable identity and the canonical name.
    let sessionStudentId = null;
    let sessionPlayerName = (playerName || 'Guest').toString().slice(0, 40);
    const requestedStudentIdClean = (requestedStudentId || '').toString().trim();
    if (requestedStudentIdClean) {
      const student = await Student.findOne({
        studentId: requestedStudentIdClean,
        classId,
      }).lean();
      if (student) {
        const primary = await resolvePrimaryStudent(student);
        sessionStudentId = primary.studentId;
        sessionPlayerName = (
          primary.nickname ||
          primary.fullName ||
          sessionPlayerName
        ).toString().slice(0, 40);
      }
    } else {
      // No roster id (public "light" login). Resolve the supplied name against
      // the class's merge set so a variant/old name ("Alyssa Tan") lands in the
      // combined "Alyssa" bucket instead of starting a fresh, split identity.
      sessionPlayerName = (
        await resolveCanonicalName(classId, sessionPlayerName)
      ).toString().slice(0, 40);
    }

    const safeTotalRounds = Number(totalRounds) || 0;
    const safeStars = Math.max(
      0,
      Math.min(Number(stars) || 0, safeTotalRounds || 999)
    );

    const safeElapsedSeconds =
      elapsedSeconds === undefined || elapsedSeconds === null
        ? undefined
        : Math.max(0, Number(elapsedSeconds) || 0);

    const safeMistakes = Math.max(0, Number(mistakes) || 0);

    const knownDeviceKinds = ['mobile', 'tablet', 'desktop', 'unknown'];

    const safeDevice =
      device && typeof device === 'object'
        ? {
            kind: knownDeviceKinds.includes(device.kind)
              ? device.kind
              : 'unknown',
            os: (device.os || 'Unknown OS').toString().slice(0, 40),
            browser: (device.browser || 'Unknown browser')
              .toString()
              .slice(0, 40),
            userAgent: (device.userAgent || '').toString().slice(0, 300),
          }
        : undefined;

    const session = await PlaySession.create({
      classId,
      game,
      gameKey: safeGameKey,
      // Leaderboard weight for this play, frozen at write time — see
      // trophyPointsForPlay above. Deliberately NOT used by any stats query.
      trophyPoints: await trophyPointsForPlay(classId, safeGameKey),
      playerName: sessionPlayerName,
      studentId: sessionStudentId,
      stars: safeStars,
      totalRounds: safeTotalRounds,
      peakStreak: Math.max(0, Number(peakStreak) || 0),
      elapsedSeconds: safeElapsedSeconds,
      mistakes: safeMistakes,
      device: safeDevice,
    });

    res.status(201).json({
      ok: true,
      id: session._id,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({
      error: 'Could not save play session',
    });
  }
});

// Delete every play session for one player in one game.
app.delete('/api/plays', async (req, res) => {
  try {
    const { game, playerName } = req.body;
    const teacher = await requireTeacher(req, res);
    if (!teacher) return;

    if (!GAME_SLUG_RE.test(game)) {
      return res.status(400).json({ error: `Invalid game slug: "${game}"` });
    }

    const result = await PlaySession.deleteMany({
      classId: teacher.classId,
      game,
      playerName,
    });

    res.json({
      ok: true,
      deleted: result.deletedCount,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({
      error: 'Could not delete play sessions',
    });
  }
});

// ---------------------------------------------------------------------------
// Shared list helpers for the paginated stats endpoints (/api/summary and
// /api/plays). The teacher panel streams these as the user scrolls, so the
// server owns filtering (game + name search), sorting, and paging instead of
// shipping thousands of rows for the client to re-derive on every render.
// ---------------------------------------------------------------------------

const LIST_LIMIT_DEFAULT = 50;
const LIST_LIMIT_MAX = 200;

// Read-only whitelists of the sort columns each list may be ordered by — any
// other value falls back to that list's default so a bad query can't inject
// an arbitrary sort expression.
// `totalMistakes` / `mistakes` are the headline sort now that wrong answers
// replaced score — the panel sorts by them so a teacher can surface who needs
// help first.
const SUMMARY_SORT_KEYS = new Set([
  'playerName',
  'game',
  'bestStreak',
  'avgMistakes',
  'lastPlayedAt',
]);
const PLAYS_SORT_KEYS = new Set([
  'playerName',
  'game',
  'stars',
  'peakStreak',
  'mistakes',
  'completedAt',
  'deviceKind',
]);

// Escapes regex metacharacters so a teacher's free-text search is matched
// literally, not interpreted as a pattern.
function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Parses + clamps the pagination/filter/sort query params shared by the two
// list endpoints. Always returns a well-formed object the caller can trust.
function parseListParams(req) {
  const limitRaw = Number.parseInt(req.query.limit, 10);
  const limit =
    Number.isInteger(limitRaw) && limitRaw > 0
      ? Math.min(limitRaw, LIST_LIMIT_MAX)
      : LIST_LIMIT_DEFAULT;

  const pageRaw = Number.parseInt(req.query.page, 10);
  const page = Number.isInteger(pageRaw) && pageRaw > 0 ? pageRaw : 1;

  const sortDirRaw = (req.query.sortDir || '').toString().toLowerCase();
  const sortDir = sortDirRaw === 'asc' ? 'asc' : 'desc';

  const sortKey = (req.query.sortKey || '').toString().trim();
  const game = (req.query.game || '').toString().trim();
  const q = (req.query.q || '').toString().trim().slice(0, 60);

  return { limit, page, sortDir, sortKey, game, q };
}

// Overall totals plus per-game statistics. Unlike the two list endpoints
// this is intentionally small and loaded once: it feeds the header cards,
// the per-game cards, and the game-filter dropdown, all of which need
// full-class aggregates that can't be derived from a single page of rows.
app.get('/api/stats', async (req, res) => {
  try {
    const teacher = await requireTeacher(req, res);
    if (!teacher) return;
    // Fold any similar-name identities together before aggregating, so the
    // totals count them as one player.
    await autoDetectMerges(teacher.classId, 'auto');
    const match = { classId: teacher.classId, ...NOT_DELETED };

    // One round-trip: facet splits the matched set into the handful of
    // aggregates the panel needs without separate scans.
    const agg = await PlaySession.aggregate([
      { $match: match },
      {
        $facet: {
          plays: [{ $count: 'n' }],
          players: [{ $group: { _id: '$playerName' } }, { $count: 'n' }],
          basic: [
            {
              $group: {
                _id: '$game',
                plays: { $sum: 1 },
                avgStars: { $avg: '$stars' },
                // Wrong answers per play. The headline metric now — `stars`
                // turned out to be a poor signal because a player can't clear
                // a round without answering correctly, so it always reached max.
                //
                // CAVEAT: this average is skewed LOW by history. `mistakes`
                // carries a schema default of 0, so plays recorded before a game
                // started reporting it are stored as a clean zero rather than
                // being absent — $avg counts them, it doesn't skip them. Games
                // 1/2/3/5/6 only began reporting in this change, so their
                // averages climb toward the truth as new plays come in.
                avgMistakes: { $avg: '$mistakes' },
                bestStreak: { $max: '$peakStreak' },
                // elapsedSeconds only exists on bonus/time-trial plays and
                // $avg ignores docs missing it, so this is the per-play
                // average completion time for a game that has any.
                avgElapsedSeconds: { $avg: '$elapsedSeconds' },
              },
            },
          ],
          // Distinct player count per game (the per-game "Players" card).
          playersPerGame: [
            { $group: { _id: { game: '$game', playerName: '$playerName' } } },
            { $group: { _id: '$_id.game', players: { $sum: 1 } } },
          ],
          // Average of each player's *best* streak for a game (not the
          // per-play average) — matches the old "per player" card label.
          bestStreakPerPlayer: [
            {
              $group: {
                _id: { game: '$game', playerName: '$playerName' },
                best: { $max: '$peakStreak' },
              },
            },
            { $group: { _id: '$_id.game', avgBestStreak: { $avg: '$best' } } },
          ],
        },
      },
    ]);

    const totalPlays = agg[0]?.plays?.[0]?.n ?? 0;
    const uniquePlayers = agg[0]?.players?.[0]?.n ?? 0;

    const byGame = new Map((agg[0]?.basic ?? []).map((g) => [g._id, g]));
    for (const g of agg[0]?.playersPerGame ?? []) {
      if (byGame.has(g._id)) byGame.get(g._id).players = g.players;
    }
    for (const g of agg[0]?.bestStreakPerPlayer ?? []) {
      if (byGame.has(g._id)) byGame.get(g._id).avgBestStreak = g.avgBestStreak;
    }

    const perGame = [...byGame.values()].sort((a, b) =>
      String(a._id).localeCompare(String(b._id))
    );

    res.json({ totalPlays, uniquePlayers, perGame });
  } catch (err) {
    console.error(err);
    res.status(500).json({
      error: 'Could not load stats',
    });
  }
});

// One row per player and game. Two response shapes depending on who asks:
//  - teacher code → class-wide, server-filtered/sorted/paginated object
//    { rows, total, page, limit, hasMore } for the streaming teacher panel.
//  - classId + playerName (single player, e.g. Home/student progress) → plain
//    array, unchanged — one player has only a handful of game rows, so it
//    never needs paging and Home/BetaHome keep working as-is.
app.get('/api/summary', async (req, res) => {
  try {
    const teacher = await teacherFromRequest(req);
    const classId = teacher?.classId || (await classIdFromRequest(req));
    let playerName = (req.query.playerName || '').toString().trim();

    if (!classId || (!teacher && !playerName)) {
      return res.status(400).json({
        error: 'Use a teacher code, or provide a valid classId and playerName',
      });
    }

    if (teacher) {
      // Class-wide view — fold similar identities together first.
      await autoDetectMerges(classId, 'auto');
    } else {
      // Single-player view: auto-detect around this name (longest-first so a
      // fuller variant wins), then resolve the requested name to its primary so
      // a child who signed in with a merged-away name still sees the combined
      // stats and score.
      await autoDetectMergesOrdered(classId, [playerName], 'auto');
      playerName = (await resolveCanonicalName(classId, playerName)).toString();
    }

    const match = { classId, ...NOT_DELETED };
    if (!teacher) match.playerName = playerName;

    // Shared grouping — sorted by completedAt first so $last picks the most
    // recent play's score/rounds rather than an arbitrary one.
    const group = [
      { $sort: { completedAt: 1 } },
      {
        $group: {
          _id: { playerName: '$playerName', game: '$game' },
          timesPlayed: { $sum: 1 },
          bestStars: { $max: '$stars' },
          lastStars: { $last: '$stars' },
          totalRounds: { $last: '$totalRounds' },
          bestStreak: { $max: '$peakStreak' },
          // Wrong answers PER PLAY, not summed. A total only grows with how
          // often the child has played, so it made a frequent player look
          // worse than an equally-accurate occasional one — the opposite of
          // what a teacher is scanning for. `timesPlayed` is in the same
          // group, so it can be derived here rather than counted client-side.
          //
          // History caveat: pre-tracking plays store the schema default of 0,
          // so they count as clean runs and drag this down until enough new
          // plays accumulate.
          avgMistakes: { $avg: '$mistakes' },
          lastPlayedAt: { $max: '$completedAt' },
          // $max ignores nulls, so this resolves to the studentId of any
          // rostered session in the group, and to null for a purely name-only
          // player.
          //
          // CAVEAT: this group is keyed on playerName, so if one class holds two
          // roster rows sharing a display name, their sessions land in one row
          // and this picks one of the two ids arbitrarily. That ambiguity is
          // inherent to grouping by name (which is what this view has always
          // done); the frontend uses the id only to pick which detail page to
          // open, and a teacher who needs certainty opens the child from the
          // Students tab, where each row is a distinct studentId.
          studentId: { $max: '$studentId' },
        },
      },
      {
        $project: {
          _id: 0,
          playerName: '$_id.playerName',
          // Carried through so the stats panel can link a row to that child's
          // detail page by their stable id. `$max` rather than `$first`: a row
          // may mix sessions recorded before and after the student was
          // rostered, and $max picks the non-null id when one exists.
          studentId: 1,
          game: '$_id.game',
          timesPlayed: 1,
          bestStars: 1,
          lastStars: 1,
          totalRounds: 1,
          bestStreak: 1,
          avgMistakes: 1,
          lastPlayedAt: 1,
        },
      },
    ];

    // Single-player path: plain array, no paging.
    if (!teacher) {
      const rows = await PlaySession.aggregate([
        { $match: match },
        ...group,
        { $sort: { game: 1 } },
      ]);
      return res.json(rows);
    }

    const { limit, page, sortDir, sortKey, game, q } = parseListParams(req);
    if (game) match.game = game;
    if (q) match.playerName = { $regex: escapeRegex(q), $options: 'i' };

    const dir = sortDir === 'asc' ? 1 : -1;
    const sortField = SUMMARY_SORT_KEYS.has(sortKey) ? sortKey : 'lastPlayedAt';

    // $facet counts the total distinct player+game rows while slicing just
    // the requested page — one scan, two results.
    const result = await PlaySession.aggregate([
      { $match: match },
      ...group,
      {
        $facet: {
          meta: [{ $count: 'total' }],
          data: [
            { $sort: { [sortField]: dir, playerName: 1, game: 1 } },
            { $skip: (page - 1) * limit },
            { $limit: limit },
          ],
        },
      },
    ]);

    const total = result[0]?.meta?.[0]?.total ?? 0;
    const rows = result[0]?.data ?? [];
    res.json({ rows, total, page, limit, hasMore: page * limit < total });
  } catch (err) {
    console.error(err);
    res.status(500).json({
      error: 'Could not load summary',
    });
  }
});

// Paginated, server-filtered/sorted feed of every individual play session,
// newest first by default. The panel streams pages as the teacher scrolls
// instead of the old behavior of returning every session in one payload.
app.get('/api/plays', async (req, res) => {
  try {
    const teacher = await requireTeacher(req, res);
    if (!teacher) return;

    await autoDetectMerges(teacher.classId, 'auto');

    const { limit, page, sortDir, sortKey, game, q } = parseListParams(req);

    const match = { classId: teacher.classId, ...NOT_DELETED };
    if (game) match.game = game;
    if (q) match.playerName = { $regex: escapeRegex(q), $options: 'i' };

    const dir = sortDir === 'asc' ? 1 : -1;
    const sortField = PLAYS_SORT_KEYS.has(sortKey) ? sortKey : 'completedAt';

    // device.kind is nested and absent on pre-device-tracking plays. Project
    // it to a top-level sortable field with a sentinel so missing values pin
    // to the bottom in both directions (mirrors the old client comparator,
    // which always placed unknowns last).
    const missingDeviceSort = sortDir === 'asc' ? '\uffff' : '\u0000';

    const result = await PlaySession.aggregate([
      { $match: match },
      {
        $facet: {
          meta: [{ $count: 'total' }],
          data: [
            {
              $addFields: {
                deviceKind: { $ifNull: ['$device.kind', missingDeviceSort] },
              },
            },
            { $sort: { [sortField]: dir, _id: dir } },
            { $skip: (page - 1) * limit },
            { $limit: limit },
            {
              $project: {
                _id: 0,
                playerName: 1,
                // Lets the stats panel link each session to the child's detail
                // page by stable id instead of by a name they may have typed
                // differently. Null on name-only plays, which fall back to a
                // name key on the client.
                studentId: 1,
                game: 1,
                stars: 1,
                totalRounds: 1,
                peakStreak: 1,
                elapsedSeconds: 1,
                mistakes: 1,
                completedAt: 1,
                device: 1,
              },
            },
          ],
        },
      },
    ]);

    const total = result[0]?.meta?.[0]?.total ?? 0;
    // Strip the transient deviceKind sort helper before returning.
    const rows = (result[0]?.data ?? []).map(({ deviceKind, ...doc }) => doc);
    res.json({ rows, total, page, limit, hasMore: page * limit < total });
  } catch (err) {
    console.error(err);
    res.status(500).json({
      error: 'Could not load play sessions',
    });
  }
});

// Most recent Friday noon, i.e. the start of the current weekly cycle.
// Matches the frontend's NextGameTimer: a new "week" begins every Friday
// at 12:00. If the caller passes ?since= (ISO timestamp), that wins, so the
// client can align the boundary to the player's local timezone.
function weekStartFridayNoon(now = new Date()) {
  const d = new Date(now);
  const daysSinceFriday = (d.getDay() + 2) % 7; // Fri→0, Sat→1 … Thu→6
  d.setDate(d.getDate() - daysSinceFriday);
  d.setHours(12, 0, 0, 0);
  // Before Friday noon today: the current week started last Friday.
  if (d.getTime() > now.getTime()) {
    d.setDate(d.getDate() - 7);
  }
  return d;
}

// Public weekly leaderboard — TROPHIES, not plays, grouped by player. Uses the
// same Friday→Friday window as the frontend timer. No teacher code required:
// this is a shared, class-level display.
//
// Each play banks its own weight (2/3/4, frozen on the row at write time — see
// trophyPointsForPlay), plus a one-off +5 once the player has played
// WEEKLY_MISSION_TARGET different games this week. The `games` set is therefore
// part of the grouping, not just a display detail.
//
// Merged identities need no special handling: a merge physically retags
// playSession.playerName to the primary, so grouping by playerName already
// folds a merged group into one child with the combined trophies.
app.get('/api/leaderboard', async (req, res) => {
  try {
    const classId = await requireClass(req, res);
    if (!classId) return;

    await autoDetectMerges(classId, 'auto');

    let since;
    const sinceParam = (req.query.since || '').toString().trim();
    if (sinceParam) {
      const parsed = new Date(sinceParam);
      if (!Number.isNaN(parsed.getTime())) since = parsed;
    }
    if (!since) since = weekStartFridayNoon(new Date());

    const rows = await PlaySession.aggregate([
      { $match: { classId, completedAt: { $gte: since }, ...NOT_DELETED } },
      {
        $group: {
          _id: '$playerName',
          playTrophies: { $sum: TROPHY_SUM },
          games: { $addToSet: '$game' },
        },
      },
      // Rename into the shape missionBonusStages() expects, add the bonus, then
      // drop the set. Done in stages, not one $add, so the three leaderboard
      // routes all pass through the SAME mission-bonus rule.
      { $addFields: { trophies: '$playTrophies' } },
      ...missionBonusStages(),
      {
        $project: {
          _id: 0,
          playerName: '$_id',
          trophies: 1,
          // How many DISTINCT games, so the board can show mission progress.
          distinctGames: { $size: '$games' },
        },
      },
      // Sort AFTER the projection, so it is ordered on the fields the client
      // actually receives. The tie-break is playerName, not `_id`: `_id` is the
      // grouping key and is dropped by the $project above, so sorting on it
      // would compare null against null and leave ties in undefined order.
      { $sort: { trophies: -1, playerName: 1 } },
    ]);

    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({
      error: 'Could not load leaderboard',
    });
  }
});

// Past weekly champions — the top few players for each COMPLETED week.
//
// There is no stored weekly state anywhere in this app: the live leaderboard
// is derived from PlaySession by sliding `since` to the most recent Friday
// noon, so a past week is reconstructed by the same group/count query over
// that week's fixed [Fri noon, next Fri noon) window. Deriving on read (rather
// than a Friday cron that snapshots a table) means a week's winners stay
// correct after a session is deleted, and a server that slept through Friday
// noon loses nothing.
//
// Teacher-scoped to the actor's own class, top 3 for each of the last 4
// completed weeks, newest first — backs the stats panel's "Past winners" view.
// NOTE: this route is registered ABOVE /api/leaderboard/:game so the literal
// "/history" segment is matched before ":game" swallows it.
const WINNERS_PER_WEEK = 3;
const WINNERS_WEEKS = 4;
app.get('/api/leaderboard/history', async (req, res) => {
  try {
    const teacher = await requireTeacher(req, res);
    if (!teacher) return;

    await autoDetectMerges(teacher.classId, 'auto');

    const since = parseWeekSince(req) || weekStartFridayNoon(new Date());
    const startMs = since.getTime();
    const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
    const weeks = [];

    for (let i = 0; i < WINNERS_WEEKS; i += 1) {
      const periodEnd = new Date(startMs - i * WEEK_MS); // exclusive
      const periodStart = new Date(startMs - (i + 1) * WEEK_MS);
      const rows = await PlaySession.aggregate([
        {
          $match: {
            classId: teacher.classId,
            completedAt: { $gte: periodStart, $lt: periodEnd },
            ...NOT_DELETED,
          },
        },
        // SAME rule as the live board and the mission view — weighted play
        // trophies plus the one-off mission bonus. A past week is reconstructed
        // from the frozen per-row `trophyPoints`, so a champion's total cannot
        // change retroactively when a teacher edits the class's game setup.
        {
          $group: {
            _id: '$playerName',
            playTrophies: { $sum: TROPHY_SUM },
            games: { $addToSet: '$game' },
          },
        },
        { $addFields: { trophies: '$playTrophies' } },
        ...missionBonusStages(),
        { $sort: { trophies: -1, _id: 1 } },
        { $limit: WINNERS_PER_WEEK },
        { $project: { _id: 0, playerName: '$_id', trophies: 1 } },
      ]);

      // Skip a week that crowned nobody so the panel only lists real weeks.
      if (rows.length > 0) {
        weeks.push({
          start: periodStart.toISOString(),
          end: periodEnd.toISOString(),
          winners: rows,
        });
      }
    }

    res.json({ weeks });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load past winners' });
  }
});

// Top ten runs for one game.
app.get('/api/leaderboard/:game', async (req, res) => {
  try {
    const classId = await requireClass(req, res);
    if (!classId) return;
    await autoDetectMerges(classId, 'auto');
    // NOT_DELETED matches every other read path. Without it a removed student's
    // sessions stayed on this board — visible to children — while the stats
    // panel and the summary had already hidden them.
    const top = await PlaySession.find({
      classId,
      game: req.params.game,
      ...NOT_DELETED,
    })
      .sort({
        stars: -1,
        peakStreak: -1,
      })
      .limit(10)
      .select('playerName stars peakStreak completedAt -_id');

    res.json(top);
  } catch (err) {
    console.error(err);
    res.status(500).json({
      error: 'Could not load leaderboard',
    });
  }
});

// ---------------------------------------------------------------------------
// Weekly mission + player summary
// ---------------------------------------------------------------------------
// All of this is derived from PlaySession inside the current Friday→Friday
// window — there is no stored "weekly state" to reset, so the boundary rolls
// over on its own exactly like the weekly champion leaderboard. The mission is
// "play 4 different games this week"; a play banks its own trophy weight (never
// one trophy per play — see TROPHY_POINTS above), and "days learning" is
// derived client-side from the returned play timestamps so the day boundary
// matches the player's timezone.
//
// WEEKLY_MISSION_TARGET is declared once, up with TROPHY_POINTS, because the
// leaderboard routes above need it too.

// ?since= (ISO) lets the client pin the boundary to its own local Friday noon;
// when absent we fall back to the server's Friday-noon computation.
//
// `weekStart` is accepted as an alias and is NOT decorative: the student detail
// client (fetchStudentStats) sends the boundary as `weekStart`, while the
// leaderboard/player routes send `since`. Only `since` used to be read here, so
// the student page silently fell back to the SERVER's Friday noon — on Render
// that is UTC, six hours ahead of a Dhaka teacher, which shifted every play made
// between midnight and 06:00 Friday into the following week. Accepting both
// names fixes the student page with no client change and keeps the existing
// `since` callers working.
//
// Unknown or malformed values fall through to null (server's own boundary)
// rather than throwing, so a hand-edited URL degrades instead of 500ing.
function parseWeekSince(req) {
  const raw = (req.query.since || req.query.weekStart || '').toString().trim();
  if (!raw) return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}

// A single player's activity since the last Friday, for their own home strip.
// A child's weekly plays are small, so we ship the play list and let the
// client derive the mission slots and distinct learning days from the same
// rows — every badge then stays in lockstep.
//
// Trophies are NOT derived client-side: the weight lives on each row
// (`trophyPoints`, frozen at write time) and the mission bonus is a rule, so
// the total is computed here. The home strip used to count `plays.length`,
// which is the TEACHER's number, not the leaderboard's — the two diverging is
// exactly what this change exists to prevent.
app.get('/api/player/weekly', async (req, res) => {
  try {
    const classId = await requireClass(req, res);
    if (!classId) return;

    let playerName = (req.query.playerName || '').toString().trim();
    if (!playerName) {
      return res.status(400).json({ error: 'playerName is required' });
    }

    // Fold similar identities, then resolve this name to its primary so the
    // child's weekly strip reflects the combined activity.
    await autoDetectMergesOrdered(classId, [playerName], 'auto');
    playerName = (await resolveCanonicalName(classId, playerName)).toString();

    const since = parseWeekSince(req) || weekStartFridayNoon(new Date());

    const plays = await PlaySession.find({
      classId,
      playerName,
      completedAt: { $gte: since },
    })
      .select('game trophyPoints completedAt -_id')
      .sort({ completedAt: 1 })
      .lean();

    // Same arithmetic as the SQL-side aggregations, applied to the handful of
    // rows this one child produced. Rows from before weighting existed have no
    // trophyPoints and count at the main weight (TROPHY_SUM's rule).
    const distinctGames = new Set(plays.map((p) => p.game)).size;
    const playTrophies = plays.reduce(
      (sum, p) => sum + (p.trophyPoints ?? TROPHY_POINTS.main),
      0
    );
    const missionComplete = distinctGames >= WEEKLY_MISSION_TARGET;

    res.json({
      since: since.toISOString(),
      target: WEEKLY_MISSION_TARGET,
      plays,
      // Leaderboard totals. `trophies` matches what the leaderboard banks;
      // `playTrophies` is the same figure before the mission bonus, so the UI
      // can show "+5" as a separate, additive badge rather than hiding it
      // inside the number.
      trophies: playTrophies + (missionComplete ? TROPHY_POINTS.missionBonus : 0),
      playTrophies,
      missionBonus: missionComplete ? TROPHY_POINTS.missionBonus : 0,
      missionComplete,
      distinctGames,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load weekly progress' });
  }
});

// Teacher-only: everyone in their own class who has completed this week's
// mission (played at least 4 different games), so the stats panel can put a
// spotlight on them. Aggregated server-side because a whole class could be
// many sessions.
app.get('/api/weekly-mission', async (req, res) => {
  try {
    const teacher = await requireTeacher(req, res);
    if (!teacher) return;

    const since = parseWeekSince(req) || weekStartFridayNoon(new Date());

    // Same weighted trophies + mission bonus as the live board, so a teacher
    // reading this sees the SAME number the child sees on the leaderboard.
    // The distinct-games filter runs AFTER the bonus stages: everyone left in
    // the result has completed the mission, so the bonus is unconditional here
    // — but going through missionBonusStages() keeps one rule in one place.
    const rows = await PlaySession.aggregate([
      { $match: { classId: teacher.classId, completedAt: { $gte: since }, ...NOT_DELETED } },
      {
        $group: {
          _id: '$playerName',
          games: { $addToSet: '$game' },
          playTrophies: { $sum: TROPHY_SUM },
        },
      },
      {
        $project: {
          _id: 0,
          playerName: '$_id',
          games: 1,
          playTrophies: 1,
          distinctGames: { $size: '$games' },
        },
      },
      { $match: { distinctGames: { $gte: WEEKLY_MISSION_TARGET } } },
      { $addFields: { trophies: '$playTrophies' } },
      ...missionBonusStages(),
      { $sort: { distinctGames: -1, trophies: -1, playerName: 1 } },
    ]);

    res.json({
      since: since.toISOString(),
      target: WEEKLY_MISSION_TARGET,
      completers: rows,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load weekly mission' });
  }
});

// ---------------------------------------------------------------------------
// Admin stats (merge-aware). Merges physically retag playerName to the primary,
// so counting distinct playerName already collapses a merged group to one.
// ---------------------------------------------------------------------------
async function computeClassStats(classId) {
  const agg = await PlaySession.aggregate([
    { $match: { classId, ...NOT_DELETED } },
    {
      $facet: {
        plays: [{ $count: 'n' }],
        players: [{ $group: { _id: '$playerName' } }, { $count: 'n' }],
        basic: [
          {
            $group: {
              _id: '$game',
              plays: { $sum: 1 },
              avgStars: { $avg: '$stars' },
              // Wrong answers per play — the headline metric, since `stars`
              // always reached max (a round can't be cleared without a correct
              // answer). See the note on the /api/stats facet: the schema
              // default of 0 means pre-tracking plays count as clean, so this
              // reads low on older data.
              avgMistakes: { $avg: '$mistakes' },
              bestStreak: { $max: '$peakStreak' },
              avgElapsedSeconds: { $avg: '$elapsedSeconds' },
            },
          },
        ],
        playersPerGame: [
          { $group: { _id: { game: '$game', playerName: '$playerName' } } },
          { $group: { _id: '$_id.game', players: { $sum: 1 } } },
        ],
      },
    },
  ]);

  const totalPlays = agg[0]?.plays?.[0]?.n ?? 0;
  const uniquePlayers = agg[0]?.players?.[0]?.n ?? 0;

  const byGame = new Map((agg[0]?.basic ?? []).map((g) => [g._id, g]));
  for (const g of agg[0]?.playersPerGame ?? []) {
    if (byGame.has(g._id)) byGame.get(g._id).players = g.players;
  }
  const perGame = [...byGame.values()].sort((a, b) =>
    String(a._id).localeCompare(String(b._id))
  );
  return { totalPlays, uniquePlayers, perGame };
}

// One summary row per class for the admin stats grid.
app.get('/api/admin/stats/classes', async (req, res) => {
  try {
    const admin = await requireAdmin(req, res);
    if (!admin) return;

    const classes = await ClassInfo.find().lean();
    const rows = await Promise.all(
      classes.map(async (classroom) => {
        const stats = await computeClassStats(classroom.classId);
        return {
          classId: classroom.classId,
          className: classroom.className,
          classAlias: classroom.classAlias || classroom.className,
          classCode: classroom.classCode || null,
          isPublic: Boolean(classroom.isPublic),
          active: classroom.active !== false,
          totalPlays: stats.totalPlays,
          totalPlayers: stats.uniquePlayers,
        };
      })
    );

    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load admin class stats' });
  }
});

// Drill-down: same shape as the teacher /api/stats but for any classId.
app.get('/api/admin/stats/classes/:classId', async (req, res) => {
  try {
    const admin = await requireAdmin(req, res);
    if (!admin) return;
    const { classId } = req.params;
    if (!(await isKnownClass(classId))) {
      return res.status(404).json({ error: 'Class not found' });
    }
    // Single-class view — fold similar identities so the unique-player count
    // and per-game breakdown reflect the combined player. (Not done in the
    // all-classes grid above, which would fan out over every class.)
    await autoDetectMerges(classId, 'auto');
    res.json(await computeClassStats(classId));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load class stats' });
  }
});

// ---------------------------------------------------------------------------
// Boot migrations (idempotent, non-destructive, legacy-preserving)
// ---------------------------------------------------------------------------
// Each runs on every deploy but no-ops once its work is done, so redeploys are
// safe. They never delete existing classes, students, codes, or play history.
// The old classType-keyed GameAccess rows are deliberately retained as a
// rollback backup rather than deleted in this pass.

// Ensures the SystemConfig singleton exists with maintenanceMode off.
async function ensureSystemConfig() {
  const existing = await SystemConfig.findById('system').lean();
  if (existing) return;
  await SystemConfig.create({ _id: 'system', maintenanceMode: false });
  console.log('Created SystemConfig singleton (maintenanceMode=false)');
}

// Creates the env-configured admin (if any) and downgrades every other
// role=admin record to teacher, so only the ADMIN_CODE account is admin.
async function migrateAdminRole() {
  if (!ADMIN_CODE) {
    console.warn(
      'ADMIN_CODE is not set — skipping admin bootstrap. Set ADMIN_CODE in the environment to create/keep an admin.'
    );
    // Still give field-less records safe defaults so nothing breaks.
    await Teacher.updateMany({ role: { $exists: false } }, { $set: { role: 'teacher' } });
    await Teacher.updateMany({ active: { $exists: false } }, { $set: { active: true } });
    return;
  }

  const adminExists = await Teacher.findOne({ code: ADMIN_CODE }).lean();
  if (!adminExists) {
    await Teacher.create({
      code: ADMIN_CODE,
      name: ADMIN_NAME,
      classId: null,
      role: 'admin',
      active: true,
    });
    // Deliberately not logging the code itself.
    console.log('Created the admin account from ADMIN_CODE.');
  }

  // Downgrade every other admin so only the env-provided code is admin.
  const downgrade = await Teacher.updateMany(
    { code: { $ne: ADMIN_CODE }, role: 'admin' },
    { $set: { role: 'teacher' } }
  );
  if (downgrade.modifiedCount > 0) {
    console.log(`Downgraded ${downgrade.modifiedCount} admin(s) to teacher`);
  }

  await Teacher.updateMany({ role: { $exists: false } }, { $set: { role: 'teacher' } });
  await Teacher.updateMany({ active: { $exists: false } }, { $set: { active: true } });
}

// Backfills the new ClassInfo fields with safe defaults. Never rewrites the
// classId, className, or image; classType is left untouched (now storage-only).
const autoCodedClasses = [];

async function migrateClassFields() {
  const classes = await ClassInfo.find({
    $or: [
      { isPublic: { $exists: false } },
      { active: { $exists: false } },
      { classCode: { $exists: false } },
      { classAlias: { $exists: false } },
      { classAlias: null },
    ],
  });

  for (const classroom of classes) {
    let changed = false;

    if (classroom.isPublic === undefined) {
      classroom.isPublic = false; // legacy classes stay private (current behavior)
      changed = true;
    }
    if (classroom.active === undefined) {
      classroom.active = true;
      changed = true;
    }
    if (!classroom.classAlias) {
      classroom.classAlias = classroom.className; // safe, preserves meaning
      changed = true;
    }
    if (!classroom.classCode) {
      classroom.classCode = await generateClassCode();
      autoCodedClasses.push({
        classId: classroom.classId,
        classCode: classroom.classCode,
      });
      changed = true;
    }

    if (changed) await classroom.save();
  }

  if (autoCodedClasses.length > 0) {
    console.log(
      'Auto-generated class codes (admin should review):',
      autoCodedClasses.map((c) => `${c.classId}=${c.classCode}`).join(', ')
    );
  }
}

// Clones classType-keyed GameAccess rows into per-class classId rows. The old
// classType rows are intentionally NOT deleted (kept as a rollback backup).
async function migrateGameAccessToClassId() {
  // CRITICAL ORDER: the legacy {classType, gameKey} unique index must be
  // dropped BEFORE any inserts. The cloned rows carry no classType, so Mongo
  // indexes them as classType:null — a second class's clones would then collide
  // on {classType:null, gameKey} and abort the deploy. syncIndexes runs after
  // the inserts to build the new partial {classId, gameKey} index instead.
  await dropLegacyGameAccessIndexes();

  const classes = await ClassInfo.find().lean();

  for (const classroom of classes) {
    // Idempotent guard: skip classes that already have their own rows.
    const already = await GameAccess.countDocuments({ classId: classroom.classId });
    if (already > 0) continue;

    const classType = classroom.classType || 'k1';
    const sourceRows = await GameAccess.find({
      classType,
      classId: { $exists: false },
    }).lean();
    if (sourceRows.length === 0) continue;

    await GameAccess.insertMany(
      sourceRows.map((row) => ({
        classId: classroom.classId,
        gameKey: row.gameKey,
        added: row.added ?? false,
        unlocked: row.unlocked ?? false,
        order: row.order ?? 0,
        shiny: row.shiny ?? false,
        updatedBy: row.updatedBy || null,
        updatedAt: row.updatedAt || new Date(),
      })),
      { ordered: false }
    );
    console.log(`Cloned ${sourceRows.length} GameAccess rows → class ${classroom.classId}`);
  }

  await GameAccess.syncIndexes();
}

// Drops the legacy classType-keyed unique index (and any legacy gameKey-only
// index) so the new partial {classId, gameKey} index from the model can take
// effect. Idempotent — a missing index is not an error.
async function dropLegacyGameAccessIndexes() {
  const existingIndexes = await GameAccess.collection.indexes();
  for (const idx of existingIndexes) {
    if (idx.name === 'classType_1_gameKey_1' || idx.name === 'gameKey_1') {
      try {
        await GameAccess.collection.dropIndex(idx.name);
        console.log(`Dropped legacy index: ${idx.name}`);
      } catch (err) {
        if (err.codeName !== 'IndexNotFound' && err.code !== 27) throw err;
      }
    }
  }
}

// One-time audit: reports duplicate or cross-conflicting codes WITHOUT renaming
// anything, since changing a code would break printed badges/shared links.
async function auditCodeConflicts() {
  const [teachers, classes, students] = await Promise.all([
    Teacher.find({ active: { $ne: false } }).select('code -_id').lean(),
    ClassInfo.find().select('classCode -_id').lean(),
    Student.find({ code: { $exists: true } }).select('code -_id').lean(),
  ]);

  const seen = new Map();
  const conflicts = [];
  const add = (code, bucket) => {
    if (!code) return;
    const key = code.toString().trim();
    if (!key) return;
    if (seen.has(key)) {
      conflicts.push({ code: key, buckets: [seen.get(key), bucket] });
    } else {
      seen.set(key, bucket);
    }
  };
  teachers.forEach((t) => add(t.code, 'teacher'));
  classes.forEach((c) => add(c.classCode, 'class'));
  students.forEach((s) => add(s.code, 'student'));

  if (conflicts.length > 0) {
    console.warn(
      `Code namespace conflicts found (${conflicts.length}) — admin should resolve:`,
      JSON.stringify(conflicts)
    );
  } else {
    console.log('Code namespace audit: no conflicts');
  }
}

// Assigns random 6-character codes to existing students that don't have one
// (added during the student-code feature rollout). Uses the same character
// set as the frontend's generateStudentCode().
async function migrateStudentCodes() {
  const CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  function makeCode() {
    let code = '';
    for (let i = 0; i < 6; i++) code += CHARS[Math.floor(Math.random() * CHARS.length)];
    return code;
  }

  const studentsWithoutCode = await Student.find({ code: { $exists: false } }).select('_id');
  if (studentsWithoutCode.length === 0) return;

  const existingCodes = new Set(
    (await Student.find({ code: { $exists: true } }).select('code -_id').lean())
      .map((s) => s.code)
  );

  const bulkOps = [];
  for (const student of studentsWithoutCode) {
    let code;
    do { code = makeCode(); } while (existingCodes.has(code));
    existingCodes.add(code);
    bulkOps.push({
      updateOne: {
        filter: { _id: student._id },
        update: { $set: { code, group: '' } },
      },
    });
  }

  if (bulkOps.length > 0) {
    await Student.bulkWrite(bulkOps);
    console.log(`Assigned codes to ${bulkOps.length} existing students`);
  }
}

// Prevent Mongoose from buffering operations while disconnected — if the
// connection drops, queries fail immediately with a clear error instead of
// queuing up silently and appearing to hang.
mongoose.set('bufferCommands', false);

mongoose
  .connect(process.env.MONGODB_URI, {
    // Close idle connections after 12 min — comfortably above the 10-min
    // cron interval, so the health-check ping always refreshes connections
    // before they expire. Prevents Render's load-balancer or MongoDB Atlas
    // from silently dropping them while still recycling truly dead ones.
    maxIdleTimeMS: 720_000,
    // Fail fast (5 s) instead of the default 30 s if the server can't
    // reach MongoDB at all — avoids a 30-second hang on cold-start.
    serverSelectionTimeoutMS: 5_000,
  })
  .then(async () => {
    await ensureSystemConfig();
    await migrateAdminRole();
    await migrateClassFields();
    await migrateGameAccessToClassId();
    await migrateStudentCodes();
    await auditCodeConflicts();
    await ClassInfo.syncIndexes();
    await Teacher.syncIndexes();
    await Student.syncIndexes();
    await PlaySession.syncIndexes();
    await PlayerMerge.syncIndexes();
    app.listen(PORT, () => {
      console.log(`Server running on port ${PORT}`);
    });
  })
  .catch((err) => {
    console.error('MongoDB connection failed:', err.message);
    process.exit(1);
  });