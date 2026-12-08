import { Router } from 'express';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { db, safeDbQuery } from '../../src/db/index.ts';
import {
  classes,
  customAttendanceSheets,
  customAttendanceTemplates,
  letterheads,
  students,
} from '../../src/db/schema.ts';
import type { CustomAttendanceColumn, Letterhead } from '../../src/types.ts';
import { getClientIp, getSchoolSettingsMap, logActivity, requireAuth, requirePermission } from '../middleware/auth.ts';
import { buildCustomAttendanceExcelBuffer } from '../services/excelService.ts';
import { generateCustomAttendancePdf } from '../services/pdfService.ts';
import { getJakartaDateISO, getJakartaNowISO, sanitizeOriginalFilename } from '../utils/domain.ts';

export const customAttendanceRouter = Router();

function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function mapTemplateRow(t: typeof customAttendanceTemplates.$inferSelect) {
  return {
    id: t.id,
    code: t.code,
    name: t.name,
    activity_type: t.activityType,
    description: t.description,
    columns: parseJsonSafe<CustomAttendanceColumn[]>(t.columnsJson, []),
    default_row_height: t.defaultRowHeight,
    is_active: t.isActive,
  };
}

function mapSheetRow(s: typeof customAttendanceSheets.$inferSelect) {
  return {
    id: s.id,
    template_id: s.templateId,
    title: s.title,
    activity_type: s.activityType,
    activity_date: s.activityDate,
    location: s.location,
    subject_name: s.subjectName,
    examiner_name: s.examinerName,
    academic_year_id: s.academicYearId,
    semester: s.semester,
    class_ids: parseJsonSafe<number[]>(s.classIdsJson, []),
    columns: parseJsonSafe<CustomAttendanceColumn[]>(s.columnsJson, []),
    rows: parseJsonSafe<Array<Record<string, string>>>(s.rowsJson, []),
    entry_mode: (s.entryMode === 'manual' ? 'manual' : 'auto') as 'auto' | 'manual',
    use_letterhead: s.useLetterhead ?? 1,
    letterhead_id: s.letterheadId ?? null,
    paper_size: (s.paperSize === 'A4' ? 'A4' : 'F4') as 'F4' | 'A4',
    orientation: (s.orientation === 'portrait' ? 'portrait' : 'landscape') as 'landscape' | 'portrait',
    start_time: s.startTime ?? null,
    end_time: s.endTime ?? null,
    show_signature_column: s.showSignatureColumn ?? 1,
    notes: s.notes,
    created_by_name: s.createdByName,
    created_at: s.createdAt,
    updated_at: s.updatedAt,
  };
}

async function resolveSheetLetterhead(useLetterhead: number, letterheadId: number | null): Promise<Letterhead | null> {
  if (useLetterhead !== 1) return null;
  const rows = letterheadId
    ? await db.select().from(letterheads).where(eq(letterheads.id, letterheadId)).limit(1)
    : await db.select().from(letterheads).where(eq(letterheads.isDefault, 1)).limit(1);
  const r = rows[0];
  if (!r) return null;
  return {
    id: r.id,
    code: r.code,
    name: r.name,
    is_default: r.isDefault,
    mode: r.mode === 'custom_image' ? 'custom_image' : 'template',
    line1: r.line1,
    line2: r.line2,
    line3: r.line3,
    address_line1: r.addressLine1,
    address_line2: r.addressLine2,
    postal_code: r.postalCode,
    phone: r.phone,
    email: r.email,
    show_npsn: r.showNpsn,
    show_postal_right: r.showPostalRight,
    left_logo_path: r.leftLogoPath,
    right_logo_path: r.rightLogoPath,
    show_right_logo: r.showRightLogo,
    custom_image_path: r.customImagePath,
    rule_style: (r.ruleStyle === 'single' || r.ruleStyle === 'double' ? r.ruleStyle : 'triple'),
    font_family: r.fontFamily === 'sans' ? 'sans' : 'times',
    config: parseJsonSafe(r.configJson, {}),
    is_active: r.isActive,
  };
}

customAttendanceRouter.get('/templates', requireAuth, requirePermission('attendance.custom.view'), async (_req, res) => {
  try {
    const items = await safeDbQuery(async () => {
      const rows = await db
        .select()
        .from(customAttendanceTemplates)
        .where(eq(customAttendanceTemplates.isActive, 1))
        .orderBy(asc(customAttendanceTemplates.id));
      return rows.map(mapTemplateRow);
    }, 'Gagal memuat template daftar hadir khusus.');
    res.json({ items });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

customAttendanceRouter.post('/templates', requireAuth, requirePermission('attendance.custom.manage'), async (req, res) => {
  try {
    const b = req.body ?? {};
    const name = String(b.name || '').trim();
    const activityType = String(b.activity_type || 'Kegiatan').trim();
    const columns = Array.isArray(b.columns) ? b.columns : [];
    if (!name || columns.length === 0) {
      res.status(400).json({ error: 'Nama template dan minimal 1 kolom wajib diisi.' });
      return;
    }

    const code = String(b.code || `CUST_${Date.now()}`).trim().toUpperCase();
    const now = getJakartaNowISO();
    const inserted = await safeDbQuery(async () => {
      const [row] = await db
        .insert(customAttendanceTemplates)
        .values({
          code,
          name,
          activityType,
          description: b.description ? String(b.description).trim() : null,
          columnsJson: JSON.stringify(columns),
          defaultRowHeight: Math.max(18, Math.min(48, Number(b.default_row_height || 26))),
          isActive: 1,
          createdBy: req.authUser!.id,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      return row;
    }, 'Gagal menyimpan template daftar hadir khusus.');

    res.status(201).json({ item: mapTemplateRow(inserted), message: 'Template daftar hadir khusus berhasil disimpan.' });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

customAttendanceRouter.get('/students-source', requireAuth, requirePermission('attendance.custom.view'), async (req, res) => {
  try {
    const rawIds = String(req.query.class_ids || '').trim();
    const classIds = rawIds
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n > 0);

    const rows = await safeDbQuery(async () => {
      const conds = [eq(students.status, 'Aktif')];
      if (classIds.length > 0) {
        conds.push(inArray(students.classId, classIds));
      }
      return db
        .select({
          id: students.id,
          nis: students.nis,
          nisn: students.nisn,
          full_name: students.fullName,
          gender: students.gender,
          class_id: students.classId,
          class_name: classes.name,
        })
        .from(students)
        .leftJoin(classes, eq(classes.id, students.classId))
        .where(and(...conds))
        .orderBy(asc(classes.gradeLevel), asc(classes.name), asc(students.fullName))
        .limit(400);
    }, 'Gagal memuat daftar siswa.');

    res.json({ students: rows });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

customAttendanceRouter.get('/sheets', requireAuth, requirePermission('attendance.custom.view'), async (_req, res) => {
  try {
    const items = await safeDbQuery(async () => {
      const rows = await db.select().from(customAttendanceSheets).orderBy(desc(customAttendanceSheets.id)).limit(100);
      return rows.map(mapSheetRow);
    }, 'Gagal memuat daftar hadir khusus.');
    res.json({ items });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

customAttendanceRouter.get('/sheets/:id', requireAuth, requirePermission('attendance.custom.view'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    const row = await safeDbQuery(async () => {
      const rows = await db.select().from(customAttendanceSheets).where(eq(customAttendanceSheets.id, id)).limit(1);
      return rows[0] ? mapSheetRow(rows[0]) : null;
    }, 'Gagal memuat detail daftar hadir khusus.');
    if (!row) {
      res.status(404).json({ error: 'Daftar hadir khusus tidak ditemukan.' });
      return;
    }
    res.json({ item: row });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

customAttendanceRouter.post('/sheets', requireAuth, requirePermission('attendance.custom.manage'), async (req, res) => {
  try {
    const b = req.body ?? {};
    const title = String(b.title || '').trim();
    const activityType = String(b.activity_type || 'Ujian').trim();
    const activityDate = String(b.activity_date || getJakartaDateISO()).trim();
    const columns = Array.isArray(b.columns) ? b.columns : [];
    const rows = Array.isArray(b.rows) ? b.rows : [];
    const classIds = Array.isArray(b.class_ids) ? b.class_ids.map(Number).filter(Number.isFinite) : [];

    if (!title || columns.length === 0) {
      res.status(400).json({ error: 'Judul daftar hadir dan minimal 1 kolom tabel wajib diisi.' });
      return;
    }

    const entryMode = b.entry_mode === 'manual' ? 'manual' : 'auto';
    const useLetterhead = b.use_letterhead === false || b.use_letterhead === 0 ? 0 : 1;
    const letterheadId = b.letterhead_id ? Number(b.letterhead_id) : null;
    const paperSize = b.paper_size === 'A4' ? 'A4' : 'F4';
    const orientation = b.orientation === 'portrait' ? 'portrait' : 'landscape';
    const startTime = b.start_time ? String(b.start_time).trim() : null;
    const endTime = b.end_time ? String(b.end_time).trim() : null;
    const showSignatureColumn = b.show_signature_column === false || b.show_signature_column === 0 ? 0 : 1;

    const now = getJakartaNowISO();
    const inserted = await safeDbQuery(async () => {
      const [row] = await db
        .insert(customAttendanceSheets)
        .values({
          templateId: b.template_id ? Number(b.template_id) : null,
          title,
          activityType,
          activityDate,
          location: b.location ? String(b.location).trim() : null,
          subjectName: b.subject_name ? String(b.subject_name).trim() : null,
          examinerName: b.examiner_name ? String(b.examiner_name).trim() : null,
          academicYearId: b.academic_year_id ? Number(b.academic_year_id) : null,
          semester: b.semester === 'Genap' ? 'Genap' : 'Ganjil',
          classIdsJson: JSON.stringify(classIds),
          columnsJson: JSON.stringify(columns),
          rowsJson: JSON.stringify(rows),
          entryMode,
          useLetterhead,
          letterheadId,
          paperSize,
          orientation,
          startTime,
          endTime,
          showSignatureColumn,
          notes: b.notes ? String(b.notes).trim() : null,
          createdBy: req.authUser!.id,
          createdByName: req.authUser!.fullName,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      return row;
    }, 'Gagal menyimpan daftar hadir khusus.');

    await logActivity({
      user: req.authUser,
      action: `Membuat daftar hadir khusus "${title}" (${activityType})`,
      module: 'Daftar Hadir Khusus',
      entityType: 'custom_attendance_sheet',
      entityId: inserted.id,
      details: `${rows.length} baris peserta (${entryMode})`,
      ipAddress: getClientIp(req),
    });

    res.status(201).json({ id: inserted.id, item: mapSheetRow(inserted), message: 'Daftar hadir khusus berhasil disimpan.' });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

customAttendanceRouter.put('/sheets/:id', requireAuth, requirePermission('attendance.custom.manage'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    const existing = await safeDbQuery(async () => {
      const rows = await db.select().from(customAttendanceSheets).where(eq(customAttendanceSheets.id, id)).limit(1);
      return rows[0];
    }, 'Gagal memeriksa daftar hadir khusus.');

    if (!existing) {
      res.status(404).json({ error: 'Daftar hadir khusus tidak ditemukan.' });
      return;
    }

    const b = req.body ?? {};
    const now = getJakartaNowISO();
    const updated = await safeDbQuery(async () => {
      const [row] = await db
        .update(customAttendanceSheets)
        .set({
          title: String(b.title ?? existing.title).trim(),
          activityType: String(b.activity_type ?? existing.activityType).trim(),
          activityDate: String(b.activity_date ?? existing.activityDate).trim(),
          location: b.location !== undefined ? String(b.location || '').trim() || null : existing.location,
          subjectName: b.subject_name !== undefined ? String(b.subject_name || '').trim() || null : existing.subjectName,
          examinerName: b.examiner_name !== undefined ? String(b.examiner_name || '').trim() || null : existing.examinerName,
          semester: b.semester === 'Genap' ? 'Genap' : b.semester === 'Ganjil' ? 'Ganjil' : existing.semester,
          classIdsJson: Array.isArray(b.class_ids)
            ? JSON.stringify(b.class_ids.map(Number).filter(Number.isFinite))
            : existing.classIdsJson,
          columnsJson: Array.isArray(b.columns) ? JSON.stringify(b.columns) : existing.columnsJson,
          rowsJson: Array.isArray(b.rows) ? JSON.stringify(b.rows) : existing.rowsJson,
          entryMode: b.entry_mode !== undefined ? (b.entry_mode === 'manual' ? 'manual' : 'auto') : existing.entryMode,
          useLetterhead:
            b.use_letterhead !== undefined ? (b.use_letterhead === false || b.use_letterhead === 0 ? 0 : 1) : existing.useLetterhead,
          letterheadId: b.letterhead_id !== undefined ? (b.letterhead_id ? Number(b.letterhead_id) : null) : existing.letterheadId,
          paperSize: b.paper_size !== undefined ? (b.paper_size === 'A4' ? 'A4' : 'F4') : existing.paperSize,
          orientation: b.orientation !== undefined ? (b.orientation === 'portrait' ? 'portrait' : 'landscape') : existing.orientation,
          startTime: b.start_time !== undefined ? String(b.start_time || '').trim() || null : existing.startTime,
          endTime: b.end_time !== undefined ? String(b.end_time || '').trim() || null : existing.endTime,
          showSignatureColumn:
            b.show_signature_column !== undefined
              ? b.show_signature_column === false || b.show_signature_column === 0
                ? 0
                : 1
              : existing.showSignatureColumn,
          notes: b.notes !== undefined ? String(b.notes || '').trim() || null : existing.notes,
          updatedAt: now,
        })
        .where(eq(customAttendanceSheets.id, id))
        .returning();
      return row;
    }, 'Gagal memperbarui daftar hadir khusus.');

    await logActivity({
      user: req.authUser,
      action: `Memperbarui daftar hadir khusus "${updated.title}"`,
      module: 'Daftar Hadir Khusus',
      entityType: 'custom_attendance_sheet',
      entityId: id,
      ipAddress: getClientIp(req),
    });

    res.json({ item: mapSheetRow(updated), message: 'Daftar hadir khusus berhasil diperbarui.' });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

customAttendanceRouter.post('/sheets/:id/duplicate', requireAuth, requirePermission('attendance.custom.manage'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    const src = await safeDbQuery(async () => {
      const rows = await db.select().from(customAttendanceSheets).where(eq(customAttendanceSheets.id, id)).limit(1);
      return rows[0];
    }, 'Gagal mencari daftar hadir khusus sumber.');
    if (!src) {
      res.status(404).json({ error: 'Daftar hadir khusus tidak ditemukan.' });
      return;
    }

    const now = getJakartaNowISO();
    const duplicated = await safeDbQuery(async () => {
      const [row] = await db
        .insert(customAttendanceSheets)
        .values({
          templateId: src.templateId,
          title: `${src.title} (Salinan)`,
          activityType: src.activityType,
          activityDate: src.activityDate,
          location: src.location,
          subjectName: src.subjectName,
          examinerName: src.examinerName,
          academicYearId: src.academicYearId,
          semester: src.semester,
          classIdsJson: src.classIdsJson,
          columnsJson: src.columnsJson,
          rowsJson: src.rowsJson,
          entryMode: src.entryMode,
          useLetterhead: src.useLetterhead,
          letterheadId: src.letterheadId,
          paperSize: src.paperSize,
          orientation: src.orientation,
          startTime: src.startTime,
          endTime: src.endTime,
          showSignatureColumn: src.showSignatureColumn,
          notes: src.notes,
          createdBy: req.authUser!.id,
          createdByName: req.authUser!.fullName,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      return row;
    }, 'Gagal menduplikasi daftar hadir khusus.');

    res.status(201).json({ id: duplicated.id, item: mapSheetRow(duplicated), message: 'Daftar hadir khusus berhasil diduplikasi.' });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

customAttendanceRouter.delete('/sheets/:id', requireAuth, requirePermission('attendance.custom.manage'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    await safeDbQuery(async () => {
      await db.delete(customAttendanceSheets).where(eq(customAttendanceSheets.id, id));
    }, 'Gagal menghapus daftar hadir khusus.');
    res.json({ ok: true, message: 'Daftar hadir khusus berhasil dihapus.' });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

customAttendanceRouter.get('/sheets/:id/export-excel', requireAuth, requirePermission('attendance.custom.view'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    const sheet = await safeDbQuery(async () => {
      const rows = await db.select().from(customAttendanceSheets).where(eq(customAttendanceSheets.id, id)).limit(1);
      return rows[0] ? mapSheetRow(rows[0]) : null;
    }, 'Gagal memuat daftar hadir khusus.');

    if (!sheet) {
      res.status(404).json({ error: 'Daftar hadir khusus tidak ditemukan.' });
      return;
    }

    const settings = await getSchoolSettingsMap();
    const buf = await buildCustomAttendanceExcelBuffer({ sheet, settings });
    const safeName = sanitizeOriginalFilename(`${sheet.title}.xlsx`);

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
    res.send(buf);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

customAttendanceRouter.get('/sheets/:id/export-pdf', requireAuth, requirePermission('attendance.custom.view'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    const sheet = await safeDbQuery(async () => {
      const rows = await db.select().from(customAttendanceSheets).where(eq(customAttendanceSheets.id, id)).limit(1);
      return rows[0] ? mapSheetRow(rows[0]) : null;
    }, 'Gagal memuat daftar hadir khusus.');

    if (!sheet) {
      res.status(404).json({ error: 'Daftar hadir khusus tidak ditemukan.' });
      return;
    }

    const [settings, letterhead] = await Promise.all([
      getSchoolSettingsMap(),
      resolveSheetLetterhead(sheet.use_letterhead, sheet.letterhead_id),
    ]);
    const buf = await generateCustomAttendancePdf({ ...sheet, letterhead }, settings);
    const safeName = sanitizeOriginalFilename(`${sheet.title}.pdf`);

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${req.query.preview === '1' ? 'inline' : 'attachment'}; filename="${safeName}"`);
    res.send(buf);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});
