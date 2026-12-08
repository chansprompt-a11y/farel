import { Router } from 'express';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { db, safeDbQuery } from '../../src/db/index.ts';
import {
  academicYears,
  attendanceRecords,
  attendanceSessions,
  classes,
  legerEntries,
  legerSheets,
  students,
  subjects,
} from '../../src/db/schema.ts';
import { getClientIp, getSchoolSettingsMap, logActivity, requireAuth } from '../middleware/auth.ts';
import { buildLegerExcelBuffer, parseLegerImportExcel } from '../services/excelService.ts';
import { generateLegerPdf } from '../services/pdfService.ts';
import {
  canAccessClass,
  getJakartaNowISO,
  resolveAllowedClassScope,
  sanitizeOriginalFilename,
} from '../utils/domain.ts';
import {
  calculateLegerRow,
  DEFAULT_LEGER_SUBJECTS,
  EKSTRAKURIKULER_PREDIKAT_OPTIONS,
  parseLegerScoreInput,
  sanitizeSubjectsConfig,
  type LegerSubjectConfig,
} from '../utils/legerCalculations.ts';
import { uploadExcelFile } from '../utils/upload.ts';

export const legerRouter = Router();

function canViewLeger(user: NonNullable<Express.Request['authUser']>): boolean {
  return (
    user.roleCode === 'admin' ||
    user.permissions.includes('leger.view') ||
    user.permissions.includes('students.view') ||
    user.permissions.includes('reports.view')
  );
}

function canManageLeger(user: NonNullable<Express.Request['authUser']>): boolean {
  return (
    user.roleCode === 'admin' ||
    user.permissions.includes('leger.manage') ||
    user.permissions.includes('students.manage') ||
    user.permissions.includes('attendance.manage')
  );
}

function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

async function aggregateClassAttendanceSummary(
  classId: number,
  academicYearId: number,
  semester: string,
): Promise<Map<number, { sick: number; permit: number; alpha: number }>> {
  const result = new Map<number, { sick: number; permit: number; alpha: number }>();
  const rows = await db
    .select({
      studentId: attendanceRecords.studentId,
      status: attendanceRecords.status,
    })
    .from(attendanceRecords)
    .innerJoin(attendanceSessions, eq(attendanceRecords.sessionId, attendanceSessions.id))
    .where(
      and(
        eq(attendanceSessions.classId, classId),
        eq(attendanceSessions.academicYearId, academicYearId),
        eq(attendanceSessions.semester, semester),
      ),
    );

  for (const r of rows) {
    const cur = result.get(r.studentId) || { sick: 0, permit: 0, alpha: 0 };
    if (r.status === 'S') cur.sick += 1;
    else if (r.status === 'I') cur.permit += 1;
    else if (r.status === 'A') cur.alpha += 1;
    result.set(r.studentId, cur);
  }
  return result;
}

async function loadOrCreateLegerData(params: {
  academicYearId: number;
  semester: 'Ganjil' | 'Genap';
  classId: number;
  updatedById?: number;
}) {
  const [ayRow, clsRow] = await Promise.all([
    db.select().from(academicYears).where(eq(academicYears.id, params.academicYearId)).limit(1),
    db.select().from(classes).where(eq(classes.id, params.classId)).limit(1),
  ]);
  const ay = ayRow[0];
  const cls = clsRow[0];
  if (!ay || !cls) {
    return null;
  }

  let sheetRows = await db
    .select()
    .from(legerSheets)
    .where(
      and(
        eq(legerSheets.academicYearId, params.academicYearId),
        eq(legerSheets.semester, params.semester),
        eq(legerSheets.classId, params.classId),
      ),
    )
    .limit(1);

  if (sheetRows.length === 0) {
    const now = getJakartaNowISO();
    const docYear = new Date().getFullYear().toString();
    const [inserted] = await db
      .insert(legerSheets)
      .values({
        academicYearId: params.academicYearId,
        semester: params.semester,
        classId: params.classId,
        homeroomTeacher: cls.homeroomTeacher || '',
        homeroomNip: cls.homeroomNip || '',
        documentYear: docYear,
        subjectsConfigJson: JSON.stringify(DEFAULT_LEGER_SUBJECTS),
        ekskulName: 'PRAMUKA',
        status: 'Draft',
        notes: '',
        updatedBy: params.updatedById ?? null,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing()
      .returning();

    if (inserted) {
      sheetRows = [inserted];
    } else {
      sheetRows = await db
        .select()
        .from(legerSheets)
        .where(
          and(
            eq(legerSheets.academicYearId, params.academicYearId),
            eq(legerSheets.semester, params.semester),
            eq(legerSheets.classId, params.classId),
          ),
        )
        .limit(1);
    }
  }

  const sheet = sheetRows[0];
  const subjectsConfig = sanitizeSubjectsConfig(parseJsonSafe(sheet.subjectsConfigJson, DEFAULT_LEGER_SUBJECTS));

  const [studentRows, existingEntries, attendanceSummaryMap] = await Promise.all([
    db
      .select({
        id: students.id,
        nis: students.nis,
        nisn: students.nisn,
        fullName: students.fullName,
        gender: students.gender,
      })
      .from(students)
      .where(and(eq(students.classId, params.classId), eq(students.status, 'Aktif')))
      .orderBy(asc(students.fullName)),
    db.select().from(legerEntries).where(eq(legerEntries.legerSheetId, sheet.id)),
    aggregateClassAttendanceSummary(params.classId, params.academicYearId, params.semester),
  ]);

  const entryMap = new Map(existingEntries.map((e) => [e.studentId, e]));

  const entries = studentRows.map((stu) => {
    const saved = entryMap.get(stu.id);
    const rawScores = parseJsonSafe<Record<string, unknown>>(saved?.scoresJson, {});
    const cleanScores: Record<string, number | null> = {};
    for (const subj of subjectsConfig) {
      const parsed = parseLegerScoreInput(rawScores[subj.key]);
      cleanScores[subj.key] = parsed.valid ? parsed.value : null;
    }
    const calc = calculateLegerRow(cleanScores, subjectsConfig);
    const autoAtt = attendanceSummaryMap.get(stu.id) || { sick: 0, permit: 0, alpha: 0 };
    const isOverride = (saved?.attendanceOverride ?? 0) === 1;

    return {
      student_id: stu.id,
      nis: stu.nis,
      nisn: stu.nisn,
      full_name: stu.fullName,
      gender: stu.gender,
      scores: cleanScores,
      total_score: calc.totalScore,
      average_score: calc.averageScore,
      filled_count: calc.filledCount,
      sick_count: isOverride ? (saved?.sickCount ?? 0) : autoAtt.sick,
      permit_count: isOverride ? (saved?.permitCount ?? 0) : autoAtt.permit,
      alpha_count: isOverride ? (saved?.alphaCount ?? 0) : autoAtt.alpha,
      auto_sick_count: autoAtt.sick,
      auto_permit_count: autoAtt.permit,
      auto_alpha_count: autoAtt.alpha,
      attendance_override: isOverride,
      extracurricular_name: saved?.extracurricularName ?? sheet.ekskulName ?? 'PRAMUKA',
      extracurricular_predicate: saved?.extracurricularPredicate ?? '',
      notes: saved?.notes ?? '',
    };
  });

  return {
    sheet: {
      id: sheet.id,
      academic_year_id: sheet.academicYearId,
      academic_year_name: ay.name,
      semester: (sheet.semester === 'Genap' ? 'Genap' : 'Ganjil') as 'Ganjil' | 'Genap',
      class_id: sheet.classId,
      class_name: cls.name,
      homeroom_teacher: sheet.homeroomTeacher ?? cls.homeroomTeacher ?? '',
      homeroom_nip: sheet.homeroomNip ?? cls.homeroomNip ?? '',
      document_year: sheet.documentYear || new Date().getFullYear().toString(),
      subjects_config: subjectsConfig,
      ekskul_name: sheet.ekskulName || 'PRAMUKA',
      status: sheet.status || 'Draft',
      notes: sheet.notes || '',
      updated_at: sheet.updatedAt,
    },
    entries,
  };
}

legerRouter.get('/options', requireAuth, async (req, res) => {
  try {
    const auth = req.authUser!;
    if (!canViewLeger(auth)) {
      res.status(403).json({ error: 'Anda tidak memiliki akses ke fitur Leger Nilai.' });
      return;
    }

    const classScope = resolveAllowedClassScope(auth);
    const data = await safeDbQuery(async () => {
      const [ayRows, classRows, subjectRows] = await Promise.all([
        db.select().from(academicYears).orderBy(desc(academicYears.isActive), desc(academicYears.name)),
        db
          .select({
            id: classes.id,
            name: classes.name,
            grade_level: classes.gradeLevel,
            academic_year_id: classes.academicYearId,
            homeroom_teacher: classes.homeroomTeacher,
            homeroom_nip: classes.homeroomNip,
            is_active: classes.isActive,
            is_archived: classes.isArchived,
          })
          .from(classes)
          .where(and(eq(classes.isArchived, 0), eq(classes.isActive, 1)))
          .orderBy(asc(classes.gradeLevel), asc(classes.name)),
        db
          .select({ id: subjects.id, code: subjects.code, name: subjects.name, category: subjects.category })
          .from(subjects)
          .where(eq(subjects.isActive, 1))
          .orderBy(asc(subjects.name)),
      ]);

      const scopedClasses = !classScope.restricted
        ? classRows
        : classRows.filter((c) => classScope.allowedClassIds.includes(c.id));

      return {
        academic_years: ayRows.map((a) => ({
          id: a.id,
          name: a.name,
          is_active: a.isActive,
          active_semester: a.activeSemester,
        })),
        classes: scopedClasses,
        master_subjects: subjectRows,
        default_subjects: DEFAULT_LEGER_SUBJECTS,
        ekskul_predicates: EKSTRAKURIKULER_PREDIKAT_OPTIONS,
      };
    }, 'Gagal memuat opsi Leger Nilai.');

    res.json(data);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

legerRouter.get('/sheet', requireAuth, async (req, res) => {
  try {
    const auth = req.authUser!;
    if (!canViewLeger(auth)) {
      res.status(403).json({ error: 'Anda tidak memiliki akses untuk melihat Leger Nilai.' });
      return;
    }

    const academicYearId = Number(req.query.academic_year_id);
    const classId = Number(req.query.class_id);
    const semester: 'Ganjil' | 'Genap' = req.query.semester === 'Genap' ? 'Genap' : 'Ganjil';

    if (!Number.isFinite(academicYearId) || !Number.isFinite(classId)) {
      res.status(400).json({ error: 'Tahun pelajaran dan kelas wajib dipilih.' });
      return;
    }

    if (!canAccessClass(auth, classId)) {
      res.status(403).json({ error: 'Anda tidak memiliki akses ke kelas tersebut.' });
      return;
    }

    const payload = await safeDbQuery(
      () => loadOrCreateLegerData({ academicYearId, semester, classId, updatedById: auth.id }),
      'Gagal memuat Leger Nilai Rapor.',
    );

    if (!payload) {
      res.status(404).json({ error: 'Tahun pelajaran atau kelas tidak ditemukan.' });
      return;
    }

    res.json(payload);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

legerRouter.put('/sheet/setup', requireAuth, async (req, res) => {
  try {
    const auth = req.authUser!;
    if (!canManageLeger(auth)) {
      res.status(403).json({ error: 'Anda tidak memiliki izin untuk mengubah pengaturan Leger Nilai.' });
      return;
    }

    const b = req.body ?? {};
    const academicYearId = Number(b.academic_year_id);
    const classId = Number(b.class_id);
    const semester: 'Ganjil' | 'Genap' = b.semester === 'Genap' ? 'Genap' : 'Ganjil';

    if (!Number.isFinite(academicYearId) || !Number.isFinite(classId)) {
      res.status(400).json({ error: 'Tahun pelajaran dan kelas wajib dipilih.' });
      return;
    }
    if (!canAccessClass(auth, classId)) {
      res.status(403).json({ error: 'Anda tidak memiliki akses ke kelas tersebut.' });
      return;
    }

    const ensured = await safeDbQuery(
      () => loadOrCreateLegerData({ academicYearId, semester, classId, updatedById: auth.id }),
      'Gagal memastikan data leger.',
    );
    if (!ensured) {
      res.status(404).json({ error: 'Data leger kelas tidak ditemukan.' });
      return;
    }

    const subjectsConfig = b.subjects_config
      ? sanitizeSubjectsConfig(b.subjects_config)
      : ensured.sheet.subjects_config;
    const now = getJakartaNowISO();

    await safeDbQuery(async () => {
      await db.transaction(async (tx) => {
        await tx
          .update(legerSheets)
          .set({
            homeroomTeacher:
              b.homeroom_teacher !== undefined ? String(b.homeroom_teacher || '').trim() : ensured.sheet.homeroom_teacher,
            homeroomNip:
              b.homeroom_nip !== undefined ? String(b.homeroom_nip || '').trim() : ensured.sheet.homeroom_nip,
            documentYear:
              b.document_year !== undefined ? String(b.document_year || '').trim() : ensured.sheet.document_year,
            subjectsConfigJson: JSON.stringify(subjectsConfig),
            ekskulName: b.ekskul_name !== undefined ? String(b.ekskul_name || '').trim() : ensured.sheet.ekskul_name,
            status: b.status !== undefined ? String(b.status || 'Draft').trim() : ensured.sheet.status,
            notes: b.notes !== undefined ? String(b.notes || '') : ensured.sheet.notes,
            updatedBy: auth.id,
            updatedAt: now,
          })
          .where(eq(legerSheets.id, ensured.sheet.id));

        const existingEntries = await tx
          .select()
          .from(legerEntries)
          .where(eq(legerEntries.legerSheetId, ensured.sheet.id));

        for (const entry of existingEntries) {
          const parsedScores = parseJsonSafe<Record<string, unknown>>(entry.scoresJson, {});
          const normalized: Record<string, number | null> = {};
          for (const subj of subjectsConfig) {
            const p = parseLegerScoreInput(parsedScores[subj.key]);
            normalized[subj.key] = p.valid ? p.value : null;
          }
          const calc = calculateLegerRow(normalized, subjectsConfig);
          await tx
            .update(legerEntries)
            .set({
              scoresJson: JSON.stringify(normalized),
              totalScore: calc.totalScore,
              averageScore: calc.averageScore,
              updatedBy: auth.id,
              updatedAt: now,
            })
            .where(eq(legerEntries.id, entry.id));
        }
      });
    }, 'Gagal menyimpan konfigurasi Leger Nilai.');

    await logActivity({
      user: auth,
      action: `Memperbarui konfigurasi leger Kelas ${ensured.sheet.class_name} (${semester})`,
      module: 'Leger Nilai Rapor',
      entityType: 'leger_sheet',
      entityId: ensured.sheet.id,
      ipAddress: getClientIp(req),
    });

    const refreshed = await loadOrCreateLegerData({ academicYearId, semester, classId, updatedById: auth.id });
    res.json({ ...refreshed, message: 'Pengaturan leger berhasil diperbarui.' });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

legerRouter.put('/entries', requireAuth, async (req, res) => {
  try {
    const auth = req.authUser!;
    if (!canManageLeger(auth)) {
      res.status(403).json({ error: 'Anda tidak memiliki izin untuk mengisi atau mengubah nilai Leger.' });
      return;
    }

    const b = req.body ?? {};
    const academicYearId = Number(b.academic_year_id);
    const classId = Number(b.class_id);
    const semester: 'Ganjil' | 'Genap' = b.semester === 'Genap' ? 'Genap' : 'Ganjil';
    const syncAttendanceAll = Boolean(b.sync_attendance_all);

    if (!Number.isFinite(academicYearId) || !Number.isFinite(classId)) {
      res.status(400).json({ error: 'Tahun pelajaran dan kelas wajib dipilih.' });
      return;
    }
    if (!canAccessClass(auth, classId)) {
      res.status(403).json({ error: 'Anda tidak memiliki akses ke kelas tersebut.' });
      return;
    }

    const ensured = await safeDbQuery(
      () => loadOrCreateLegerData({ academicYearId, semester, classId, updatedById: auth.id }),
      'Gagal memuat Leger Nilai.',
    );
    if (!ensured) {
      res.status(404).json({ error: 'Data leger kelas tidak ditemukan.' });
      return;
    }

    const subjectsConfig: LegerSubjectConfig[] = ensured.sheet.subjects_config;
    const now = getJakartaNowISO();

    if (syncAttendanceAll) {
      await safeDbQuery(async () => {
        const autoMap = await aggregateClassAttendanceSummary(classId, academicYearId, semester);
        await db.transaction(async (tx) => {
          for (const entryRow of ensured.entries) {
            const auto = autoMap.get(entryRow.student_id) || { sick: 0, permit: 0, alpha: 0 };
            await tx
              .insert(legerEntries)
              .values({
                legerSheetId: ensured.sheet.id,
                studentId: entryRow.student_id,
                scoresJson: JSON.stringify(entryRow.scores),
                totalScore: entryRow.total_score,
                averageScore: entryRow.average_score,
                sickCount: auto.sick,
                permitCount: auto.permit,
                alphaCount: auto.alpha,
                attendanceOverride: 0,
                extracurricularName: entryRow.extracurricular_name || ensured.sheet.ekskul_name,
                extracurricularPredicate: entryRow.extracurricular_predicate || '',
                notes: entryRow.notes || '',
                updatedBy: auth.id,
                updatedAt: now,
              })
              .onConflictDoUpdate({
                target: [legerEntries.legerSheetId, legerEntries.studentId],
                set: {
                  sickCount: auto.sick,
                  permitCount: auto.permit,
                  alphaCount: auto.alpha,
                  attendanceOverride: 0,
                  updatedBy: auth.id,
                  updatedAt: now,
                },
              });
          }
          await tx
            .update(legerSheets)
            .set({ updatedBy: auth.id, updatedAt: now })
            .where(eq(legerSheets.id, ensured.sheet.id));
        });
      }, 'Gagal menyinkronkan data absensi ke Leger Nilai.');

      const refreshed = await loadOrCreateLegerData({ academicYearId, semester, classId, updatedById: auth.id });
      res.json({ ...refreshed, saved_at: now, message: 'Ketidakhadiran berhasil disinkronkan dari Absensi Harian.' });
      return;
    }

    const incomingEntries = Array.isArray(b.entries) ? b.entries : [];
    if (incomingEntries.length === 0) {
      res.status(400).json({ error: 'Tidak ada data nilai siswa untuk disimpan.' });
      return;
    }

    const validStudentIds = new Set(ensured.entries.map((e) => e.student_id));
    for (const item of incomingEntries) {
      const studentId = Number(item.student_id);
      if (!validStudentIds.has(studentId)) continue;
      const rawScores = (item.scores && typeof item.scores === 'object' ? item.scores : {}) as Record<string, unknown>;
      for (const subj of subjectsConfig) {
        if (Object.prototype.hasOwnProperty.call(rawScores, subj.key)) {
          const parsed = parseLegerScoreInput(rawScores[subj.key]);
          if (!parsed.valid) {
            res.status(400).json({ error: parsed.error || `Nilai ${subj.code} tidak valid.` });
            return;
          }
        }
      }
    }

    await safeDbQuery(async () => {
      await db.transaction(async (tx) => {
        for (const item of incomingEntries) {
          const studentId = Number(item.student_id);
          if (!validStudentIds.has(studentId)) continue;

          const existing = ensured.entries.find((e) => e.student_id === studentId);
          const mergedScores: Record<string, number | null> = { ...(existing?.scores || {}) };
          const rawScores = (item.scores && typeof item.scores === 'object' ? item.scores : {}) as Record<string, unknown>;

          for (const subj of subjectsConfig) {
            if (Object.prototype.hasOwnProperty.call(rawScores, subj.key)) {
              const parsed = parseLegerScoreInput(rawScores[subj.key]);
              mergedScores[subj.key] = parsed.valid ? parsed.value : null;
            }
          }

          const calc = calculateLegerRow(mergedScores, subjectsConfig);
          const sickCount =
            item.sick_count !== undefined ? Math.max(0, Math.floor(Number(item.sick_count) || 0)) : (existing?.sick_count ?? 0);
          const permitCount =
            item.permit_count !== undefined
              ? Math.max(0, Math.floor(Number(item.permit_count) || 0))
              : (existing?.permit_count ?? 0);
          const alphaCount =
            item.alpha_count !== undefined
              ? Math.max(0, Math.floor(Number(item.alpha_count) || 0))
              : (existing?.alpha_count ?? 0);

          const attendanceOverride =
            item.attendance_override !== undefined
              ? item.attendance_override
                ? 1
                : 0
              : sickCount !== (existing?.auto_sick_count ?? 0) ||
                  permitCount !== (existing?.auto_permit_count ?? 0) ||
                  alphaCount !== (existing?.auto_alpha_count ?? 0)
                ? 1
                : existing?.attendance_override
                  ? 1
                  : 0;

          const ekskulName =
            item.extracurricular_name !== undefined
              ? String(item.extracurricular_name || '').trim()
              : existing?.extracurricular_name || ensured.sheet.ekskul_name;
          const ekskulPred =
            item.extracurricular_predicate !== undefined
              ? String(item.extracurricular_predicate || '').trim().toUpperCase().slice(0, 12)
              : existing?.extracurricular_predicate || '';
          const notes = item.notes !== undefined ? String(item.notes || '') : existing?.notes || '';

          await tx
            .insert(legerEntries)
            .values({
              legerSheetId: ensured.sheet.id,
              studentId,
              scoresJson: JSON.stringify(mergedScores),
              totalScore: calc.totalScore,
              averageScore: calc.averageScore,
              sickCount,
              permitCount,
              alphaCount,
              attendanceOverride,
              extracurricularName: ekskulName,
              extracurricularPredicate: ekskulPred,
              notes,
              updatedBy: auth.id,
              updatedAt: now,
            })
            .onConflictDoUpdate({
              target: [legerEntries.legerSheetId, legerEntries.studentId],
              set: {
                scoresJson: JSON.stringify(mergedScores),
                totalScore: calc.totalScore,
                averageScore: calc.averageScore,
                sickCount,
                permitCount,
                alphaCount,
                attendanceOverride,
                extracurricularName: ekskulName,
                extracurricularPredicate: ekskulPred,
                notes,
                updatedBy: auth.id,
                updatedAt: now,
              },
            });
        }

        await tx
          .update(legerSheets)
          .set({ updatedBy: auth.id, updatedAt: now })
          .where(eq(legerSheets.id, ensured.sheet.id));
      });
    }, 'Gagal menyimpan nilai Leger ke database.');

    const refreshed = await loadOrCreateLegerData({ academicYearId, semester, classId, updatedById: auth.id });
    res.json({ ...refreshed, saved_at: now, message: 'Nilai leger berhasil disimpan.' });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

legerRouter.post('/import-excel', requireAuth, uploadExcelFile.single('file'), async (req, res) => {
  try {
    const auth = req.authUser!;
    if (!canManageLeger(auth)) {
      res.status(403).json({ error: 'Anda tidak memiliki izin untuk mengimpor nilai Leger.' });
      return;
    }

    if (!req.file) {
      res.status(400).json({ error: 'File Excel (.xlsx) wajib dipilih.' });
      return;
    }

    const academicYearId = Number(req.body?.academic_year_id);
    const classId = Number(req.body?.class_id);
    const semester: 'Ganjil' | 'Genap' = req.body?.semester === 'Genap' ? 'Genap' : 'Ganjil';

    if (!Number.isFinite(academicYearId) || !Number.isFinite(classId)) {
      res.status(400).json({ error: 'Tahun pelajaran dan kelas tujuan impor wajib dipilih.' });
      return;
    }
    if (!canAccessClass(auth, classId)) {
      res.status(403).json({ error: 'Anda tidak memiliki akses ke kelas tersebut.' });
      return;
    }

    const ensured = await safeDbQuery(
      () => loadOrCreateLegerData({ academicYearId, semester, classId, updatedById: auth.id }),
      'Gagal memuat Leger Nilai.',
    );
    if (!ensured) {
      res.status(404).json({ error: 'Data leger kelas tidak ditemukan.' });
      return;
    }

    const parsed = await parseLegerImportExcel(req.file.buffer, ensured.sheet.subjects_config);
    if (!parsed.ok) {
      res.status(400).json({ error: parsed.error || 'Gagal membaca file Excel Leger.' });
      return;
    }

    const byNis = new Map<string, (typeof ensured.entries)[number]>();
    const byNisn = new Map<string, (typeof ensured.entries)[number]>();
    const byName = new Map<string, (typeof ensured.entries)[number]>();
    for (const entry of ensured.entries) {
      if (entry.nis) byNis.set(entry.nis.trim().toLowerCase(), entry);
      if (entry.nisn) byNisn.set(entry.nisn.trim().toLowerCase(), entry);
      byName.set(entry.full_name.trim().toLowerCase(), entry);
    }

    const now = getJakartaNowISO();
    let updatedCount = 0;
    const unmatchedNames: string[] = [];

    await safeDbQuery(async () => {
      await db.transaction(async (tx) => {
        for (const row of parsed.rows) {
          const match =
            (row.nis ? byNis.get(row.nis.trim().toLowerCase()) : undefined) ||
            (row.nisn ? byNisn.get(row.nisn.trim().toLowerCase()) : undefined) ||
            (row.full_name ? byName.get(row.full_name.trim().toLowerCase()) : undefined);

          if (!match) {
            unmatchedNames.push(row.full_name || row.nis || `Baris ${row.rowNumber}`);
            continue;
          }

          const mergedScores: Record<string, number | null> = { ...match.scores };
          for (const [k, v] of Object.entries(row.scores)) {
            mergedScores[k] = v;
          }
          const calc = calculateLegerRow(mergedScores, ensured.sheet.subjects_config);
          const sickCount = row.sick_count ?? match.sick_count;
          const permitCount = row.permit_count ?? match.permit_count;
          const alphaCount = row.alpha_count ?? match.alpha_count;
          const hasAttOverride =
            row.sick_count !== undefined || row.permit_count !== undefined || row.alpha_count !== undefined
              ? 1
              : match.attendance_override
                ? 1
                : 0;

          await tx
            .insert(legerEntries)
            .values({
              legerSheetId: ensured.sheet.id,
              studentId: match.student_id,
              scoresJson: JSON.stringify(mergedScores),
              totalScore: calc.totalScore,
              averageScore: calc.averageScore,
              sickCount,
              permitCount,
              alphaCount,
              attendanceOverride: hasAttOverride,
              extracurricularName: match.extracurricular_name || ensured.sheet.ekskul_name,
              extracurricularPredicate: row.extracurricular_predicate ?? match.extracurricular_predicate,
              notes: match.notes,
              updatedBy: auth.id,
              updatedAt: now,
            })
            .onConflictDoUpdate({
              target: [legerEntries.legerSheetId, legerEntries.studentId],
              set: {
                scoresJson: JSON.stringify(mergedScores),
                totalScore: calc.totalScore,
                averageScore: calc.averageScore,
                sickCount,
                permitCount,
                alphaCount,
                attendanceOverride: hasAttOverride,
                extracurricularPredicate: row.extracurricular_predicate ?? match.extracurricular_predicate,
                updatedBy: auth.id,
                updatedAt: now,
              },
            });
          updatedCount++;
        }

        await tx
          .update(legerSheets)
          .set({ updatedBy: auth.id, updatedAt: now })
          .where(eq(legerSheets.id, ensured.sheet.id));
      });
    }, 'Gagal mengimpor nilai Leger dari Excel.');

    await logActivity({
      user: auth,
      action: `Mengimpor Excel Leger Kelas ${ensured.sheet.class_name} (${updatedCount} siswa diperbarui)`,
      module: 'Leger Nilai Rapor',
      entityType: 'leger_sheet',
      entityId: ensured.sheet.id,
      ipAddress: getClientIp(req),
    });

    const refreshed = await loadOrCreateLegerData({ academicYearId, semester, classId, updatedById: auth.id });
    res.json({
      ...refreshed,
      updatedCount,
      unmatchedNames,
      message: `${updatedCount} data nilai siswa berhasil diimpor dari Excel.`,
    });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

legerRouter.get('/export-excel', requireAuth, async (req, res) => {
  try {
    const auth = req.authUser!;
    if (!canViewLeger(auth)) {
      res.status(403).json({ error: 'Anda tidak memiliki izin untuk mengekspor Leger Nilai.' });
      return;
    }

    const academicYearId = Number(req.query.academic_year_id);
    const classId = Number(req.query.class_id);
    const semester: 'Ganjil' | 'Genap' = req.query.semester === 'Genap' ? 'Genap' : 'Ganjil';

    if (!Number.isFinite(academicYearId) || !Number.isFinite(classId)) {
      res.status(400).json({ error: 'Tahun pelajaran dan kelas wajib dipilih.' });
      return;
    }
    if (!canAccessClass(auth, classId)) {
      res.status(403).json({ error: 'Anda tidak memiliki akses ke kelas tersebut.' });
      return;
    }

    const data = await safeDbQuery(
      () => loadOrCreateLegerData({ academicYearId, semester, classId, updatedById: auth.id }),
      'Gagal memuat Leger Nilai.',
    );
    if (!data) {
      res.status(404).json({ error: 'Leger kelas tidak ditemukan.' });
      return;
    }

    const settings = await getSchoolSettingsMap();
    const buf = await buildLegerExcelBuffer({
      academicYearName: data.sheet.academic_year_name,
      semester: data.sheet.semester,
      className: data.sheet.class_name,
      homeroomTeacher: data.sheet.homeroom_teacher,
      homeroomNip: data.sheet.homeroom_nip,
      documentYear: data.sheet.document_year,
      ekskulName: data.sheet.ekskul_name,
      subjectsConfig: data.sheet.subjects_config,
      rows: data.entries,
      settings,
    });

    const filename = sanitizeOriginalFilename(
      `Leger-Kelas-${data.sheet.class_name}-${data.sheet.semester}-${data.sheet.academic_year_name}.xlsx`,
    );
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(buf);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

legerRouter.get('/export-pdf', requireAuth, async (req, res) => {
  try {
    const auth = req.authUser!;
    if (!canViewLeger(auth)) {
      res.status(403).json({ error: 'Anda tidak memiliki izin untuk mengekspor PDF Leger Nilai.' });
      return;
    }

    const academicYearId = Number(req.query.academic_year_id);
    const classId = Number(req.query.class_id);
    const semester: 'Ganjil' | 'Genap' = req.query.semester === 'Genap' ? 'Genap' : 'Ganjil';

    if (!Number.isFinite(academicYearId) || !Number.isFinite(classId)) {
      res.status(400).json({ error: 'Tahun pelajaran dan kelas wajib dipilih.' });
      return;
    }
    if (!canAccessClass(auth, classId)) {
      res.status(403).json({ error: 'Anda tidak memiliki akses ke kelas tersebut.' });
      return;
    }

    const data = await safeDbQuery(
      () => loadOrCreateLegerData({ academicYearId, semester, classId, updatedById: auth.id }),
      'Gagal memuat Leger Nilai.',
    );
    if (!data) {
      res.status(404).json({ error: 'Leger kelas tidak ditemukan.' });
      return;
    }

    const settings = await getSchoolSettingsMap();
    const buf = await generateLegerPdf(
      {
        academicYearName: data.sheet.academic_year_name,
        semester: data.sheet.semester,
        className: data.sheet.class_name,
        homeroomTeacher: data.sheet.homeroom_teacher,
        homeroomNip: data.sheet.homeroom_nip,
        documentYear: data.sheet.document_year,
        ekskulName: data.sheet.ekskul_name,
        subjectsConfig: data.sheet.subjects_config,
        rows: data.entries,
      },
      settings,
    );

    const filename = sanitizeOriginalFilename(
      `Leger-Kelas-${data.sheet.class_name}-${data.sheet.semester}-${data.sheet.academic_year_name}.pdf`,
    );
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${req.query.preview === '1' ? 'inline' : 'attachment'}; filename="${filename}"`);
    res.send(buf);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});
