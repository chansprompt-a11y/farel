import path from 'node:path';
import { Router } from 'express';
import { and, asc, desc, eq, ilike, ne, or } from 'drizzle-orm';
import { db, safeDbQuery } from '../../src/db/index.ts';
import {
  privateDraftFiles,
  privateDraftFolders,
  privateDraftShares,
  roles,
  users,
} from '../../src/db/schema.ts';
import { requireAuth } from '../middleware/auth.ts';
import { getJakartaNowISO, sanitizeOriginalFilename } from '../utils/domain.ts';
import {
  decryptBufferAesGcm,
  decryptTextAesGcm,
  encryptBufferAesGcm,
  encryptTextAesGcm,
  getStoredFileBuffer,
  removeStoredFileIfExists,
  saveRawBufferToDb,
  uploadPrivateDraftFile,
} from '../utils/upload.ts';

export const privateDraftRouter = Router();

/**
 * STRICT PRIVACY ISOLATION:
 * Setiap folder & berkas draft pribadi HANYA dapat diakses oleh pemiliknya (`ownerUserId === req.authUser.id`),
 * ATAU penerima spesifik yang terdaftar eksplisit pada `private_draft_shares`.
 * Administrator/Operator TIDAK memiliki hak akses bypass ke draft pribadi pengguna lain.
 */

function mapFolderRow(
  f: typeof privateDraftFolders.$inferSelect,
  countMap?: Map<number, number>,
) {
  return {
    id: f.id,
    owner_user_id: f.ownerUserId,
    parent_id: f.parentId,
    name: f.name,
    category: f.category,
    color: f.color || '#0B4EA2',
    item_count: countMap ? countMap.get(f.id) ?? 0 : undefined,
    created_at: f.createdAt,
    updated_at: f.updatedAt,
  };
}

function mapFileRow(
  f: typeof privateDraftFiles.$inferSelect,
  extra?: {
    owner_name?: string;
    note_content?: string | null;
    shares?: Array<{
      id: number;
      shared_with_user_id: number;
      full_name: string;
      username: string;
      role_name: string;
      can_download: number;
      created_at: string;
    }>;
    is_shared?: boolean;
    can_download?: number;
  },
) {
  return {
    id: f.id,
    owner_user_id: f.ownerUserId,
    owner_name: extra?.owner_name,
    folder_id: f.folderId,
    title: f.title,
    category: f.category,
    item_type: (f.itemType === 'note' ? 'note' : 'file') as 'file' | 'note',
    file_name: f.fileName,
    mime_type: f.mimeType,
    file_size: f.fileSize,
    notes: f.notes,
    note_content: extra?.note_content,
    shares: extra?.shares,
    is_shared: extra?.is_shared,
    can_download: extra?.can_download,
    created_at: f.createdAt,
    updated_at: f.updatedAt,
  };
}

privateDraftRouter.get('/folders', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser!.id;
    const data = await safeDbQuery(async () => {
      const [folderRows, fileRows] = await Promise.all([
        db
          .select()
          .from(privateDraftFolders)
          .where(eq(privateDraftFolders.ownerUserId, userId))
          .orderBy(asc(privateDraftFolders.name)),
        db
          .select({ folderId: privateDraftFiles.folderId })
          .from(privateDraftFiles)
          .where(eq(privateDraftFiles.ownerUserId, userId)),
      ]);
      const counts = new Map<number, number>();
      for (const f of fileRows) {
        if (f.folderId) {
          counts.set(f.folderId, (counts.get(f.folderId) || 0) + 1);
        }
      }
      return folderRows.map((row) => mapFolderRow(row, counts));
    }, 'Gagal memuat folder draft pribadi.');

    res.json({ folders: data });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

privateDraftRouter.post('/folders', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser!.id;
    const b = req.body ?? {};
    const name = String(b.name || '').trim();
    const category = String(b.category || 'Catatan Pribadi').trim();
    const color = String(b.color || '#0B4EA2').trim();
    const parentId = b.parent_id ? Number(b.parent_id) : null;

    if (!name) {
      res.status(400).json({ error: 'Nama folder wajib diisi.' });
      return;
    }

    if (parentId) {
      const parentRows = await db
        .select({ id: privateDraftFolders.id })
        .from(privateDraftFolders)
        .where(and(eq(privateDraftFolders.id, parentId), eq(privateDraftFolders.ownerUserId, userId)))
        .limit(1);
      if (parentRows.length === 0) {
        res.status(403).json({ error: 'Folder induk tidak ditemukan atau bukan milik Anda.' });
        return;
      }
    }

    const now = getJakartaNowISO();
    const inserted = await safeDbQuery(async () => {
      const [row] = await db
        .insert(privateDraftFolders)
        .values({
          ownerUserId: userId,
          parentId,
          name,
          category,
          color,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      return row;
    }, 'Gagal membuat folder pribadi.');

    res.status(201).json({ folder: mapFolderRow(inserted), message: 'Folder draft pribadi berhasil dibuat.' });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

privateDraftRouter.put('/folders/:id', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser!.id;
    const id = Number(req.params.id);
    const existing = await safeDbQuery(async () => {
      const rows = await db.select().from(privateDraftFolders).where(eq(privateDraftFolders.id, id)).limit(1);
      return rows[0] ?? null;
    }, 'Gagal memeriksa folder.');

    if (!existing || existing.ownerUserId !== userId) {
      res.status(403).json({ error: 'Akses ditolak: Anda hanya dapat mengubah folder pribadi Anda sendiri.' });
      return;
    }

    const b = req.body ?? {};
    const name = b.name !== undefined ? String(b.name || '').trim() : existing.name;
    if (!name) {
      res.status(400).json({ error: 'Nama folder tidak boleh kosong.' });
      return;
    }
    const category = b.category !== undefined ? String(b.category || '').trim() : existing.category;
    const color = b.color !== undefined ? String(b.color || '#0B4EA2').trim() : existing.color;
    const now = getJakartaNowISO();

    const updated = await safeDbQuery(async () => {
      const [row] = await db
        .update(privateDraftFolders)
        .set({ name, category, color, updatedAt: now })
        .where(and(eq(privateDraftFolders.id, id), eq(privateDraftFolders.ownerUserId, userId)))
        .returning();
      return row;
    }, 'Gagal memperbarui folder pribadi.');

    res.json({ folder: mapFolderRow(updated), message: 'Folder pribadi berhasil diperbarui.' });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

privateDraftRouter.delete('/folders/:id', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser!.id;
    const id = Number(req.params.id);
    const existing = await safeDbQuery(async () => {
      const rows = await db.select().from(privateDraftFolders).where(eq(privateDraftFolders.id, id)).limit(1);
      return rows[0] ?? null;
    }, 'Gagal memeriksa folder.');

    if (!existing || existing.ownerUserId !== userId) {
      res.status(403).json({ error: 'Akses ditolak: Anda hanya dapat menghapus folder pribadi Anda sendiri.' });
      return;
    }

    await safeDbQuery(async () => {
      await db.transaction(async (tx) => {
        await tx
          .update(privateDraftFiles)
          .set({ folderId: null })
          .where(and(eq(privateDraftFiles.folderId, id), eq(privateDraftFiles.ownerUserId, userId)));
        await tx
          .update(privateDraftFolders)
          .set({ parentId: existing.parentId })
          .where(and(eq(privateDraftFolders.parentId, id), eq(privateDraftFolders.ownerUserId, userId)));
        await tx
          .delete(privateDraftFolders)
          .where(and(eq(privateDraftFolders.id, id), eq(privateDraftFolders.ownerUserId, userId)));
      });
    }, 'Gagal menghapus folder pribadi.');

    res.json({ ok: true, message: 'Folder pribadi berhasil dihapus.' });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

privateDraftRouter.get('/files', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser!.id;
    const folderIdParam = req.query.folder_id;
    const category = String(req.query.category || '').trim();
    const q = String(req.query.q || '').trim();

    const items = await safeDbQuery(async () => {
      const filters = [eq(privateDraftFiles.ownerUserId, userId)];
      if (folderIdParam === 'root') {
        filters.push(eq(privateDraftFiles.folderId, 0)); // placeholder handled below
      }
      const rows = await db
        .select()
        .from(privateDraftFiles)
        .where(
          and(
            eq(privateDraftFiles.ownerUserId, userId),
            category && category !== 'all' ? eq(privateDraftFiles.category, category) : undefined,
            q
              ? or(
                  ilike(privateDraftFiles.title, `%${q}%`),
                  ilike(privateDraftFiles.fileName, `%${q}%`),
                  ilike(privateDraftFiles.notes, `%${q}%`),
                )
              : undefined,
          ),
        )
        .orderBy(desc(privateDraftFiles.updatedAt));

      const filteredByFolder =
        folderIdParam === 'root'
          ? rows.filter((r) => r.folderId === null)
          : folderIdParam && Number.isFinite(Number(folderIdParam))
            ? rows.filter((r) => r.folderId === Number(folderIdParam))
            : rows;

      const shareRows = await db
        .select({
          id: privateDraftShares.id,
          fileId: privateDraftShares.fileId,
          sharedWithUserId: privateDraftShares.sharedWithUserId,
          fullName: users.fullName,
          username: users.username,
          roleName: roles.name,
          canDownload: privateDraftShares.canDownload,
          createdAt: privateDraftShares.createdAt,
        })
        .from(privateDraftShares)
        .innerJoin(users, eq(privateDraftShares.sharedWithUserId, users.id))
        .innerJoin(roles, eq(users.roleId, roles.id))
        .where(eq(privateDraftShares.ownerUserId, userId));

      const shareMap = new Map<
        number,
        Array<{
          id: number;
          shared_with_user_id: number;
          full_name: string;
          username: string;
          role_name: string;
          can_download: number;
          created_at: string;
        }>
      >();
      for (const s of shareRows) {
        const list = shareMap.get(s.fileId) || [];
        list.push({
          id: s.id,
          shared_with_user_id: s.sharedWithUserId,
          full_name: s.fullName,
          username: s.username || s.fullName,
          role_name: s.roleName,
          can_download: s.canDownload,
          created_at: s.createdAt,
        });
        shareMap.set(s.fileId, list);
      }

      return filteredByFolder.map((row) =>
        mapFileRow(row, {
          owner_name: req.authUser!.fullName,
          shares: shareMap.get(row.id) || [],
        }),
      );
    }, 'Gagal memuat daftar draft pribadi.');

    res.json({ files: items });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

privateDraftRouter.post('/files', requireAuth, uploadPrivateDraftFile.single('file'), async (req, res) => {
  try {
    const userId = req.authUser!.id;
    if (!req.file) {
      res.status(400).json({ error: 'Berkas draft wajib dipilih.' });
      return;
    }

    const b = req.body ?? {};
    const folderId = b.folder_id && Number.isFinite(Number(b.folder_id)) ? Number(b.folder_id) : null;
    if (folderId) {
      const fCheck = await db
        .select({ id: privateDraftFolders.id })
        .from(privateDraftFolders)
        .where(and(eq(privateDraftFolders.id, folderId), eq(privateDraftFolders.ownerUserId, userId)))
        .limit(1);
      if (fCheck.length === 0) {
        res.status(403).json({ error: 'Folder tujuan tidak ditemukan atau bukan milik Anda.' });
        return;
      }
    }

    const safeName = sanitizeOriginalFilename(req.file.originalname);
    const title = String(b.title || '').trim() || safeName;
    const category = String(b.category || 'Draft Pribadi').trim();
    const notes = b.notes ? String(b.notes).trim() : null;

    // Enkripsi AES-256-GCM sebelum menyimpan ke database
    const { cipherBuffer, ivBase64, tagBase64 } = await encryptBufferAesGcm(req.file.buffer);
    const storageKey = `private-drafts/${userId}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}${path.extname(safeName).toLowerCase()}.enc`;

    await saveRawBufferToDb({
      storageKey,
      originalName: `${safeName}.enc`,
      mimeType: 'application/octet-stream',
      buffer: cipherBuffer,
    });

    const now = getJakartaNowISO();
    const inserted = await safeDbQuery(async () => {
      const [row] = await db
        .insert(privateDraftFiles)
        .values({
          ownerUserId: userId,
          folderId,
          title,
          category,
          itemType: 'file',
          fileName: safeName,
          storedPath: storageKey,
          mimeType: req.file!.mimetype || 'application/octet-stream',
          fileSize: req.file!.size || req.file!.buffer.length,
          encryptionIv: ivBase64,
          encryptionTag: tagBase64,
          notes,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      return row;
    }, 'Gagal menyimpan berkas draft pribadi.');

    res.status(201).json({
      item: mapFileRow(inserted, { owner_name: req.authUser!.fullName, shares: [] }),
      message: 'Berkas berhasil dienkripsi dan disimpan ke Draft Pribadi Anda.',
    });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

privateDraftRouter.post('/notes', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser!.id;
    const b = req.body ?? {};
    const title = String(b.title || '').trim();
    const content = String(b.content ?? '');
    const category = String(b.category || 'Catatan Pribadi').trim();
    const notes = b.notes ? String(b.notes).trim() : null;
    const folderId = b.folder_id && Number.isFinite(Number(b.folder_id)) ? Number(b.folder_id) : null;

    if (!title) {
      res.status(400).json({ error: 'Judul catatan pribadi wajib diisi.' });
      return;
    }

    if (folderId) {
      const fCheck = await db
        .select({ id: privateDraftFolders.id })
        .from(privateDraftFolders)
        .where(and(eq(privateDraftFolders.id, folderId), eq(privateDraftFolders.ownerUserId, userId)))
        .limit(1);
      if (fCheck.length === 0) {
        res.status(403).json({ error: 'Folder tujuan tidak ditemukan atau bukan milik Anda.' });
        return;
      }
    }

    const encrypted = await encryptTextAesGcm(content);
    const now = getJakartaNowISO();
    const inserted = await safeDbQuery(async () => {
      const [row] = await db
        .insert(privateDraftFiles)
        .values({
          ownerUserId: userId,
          folderId,
          title,
          category,
          itemType: 'note',
          fileName: `${sanitizeOriginalFilename(title)}.txt`,
          mimeType: 'text/plain; charset=utf-8',
          fileSize: Buffer.byteLength(content, 'utf8'),
          encryptionIv: encrypted.ivBase64,
          encryptionTag: encrypted.tagBase64,
          contentEncrypted: encrypted.cipherBase64,
          notes,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      return row;
    }, 'Gagal menyimpan catatan pribadi.');

    res.status(201).json({
      item: mapFileRow(inserted, {
        owner_name: req.authUser!.fullName,
        note_content: content,
        shares: [],
      }),
      message: 'Catatan pribadi berhasil dienkripsi dan disimpan.',
    });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

privateDraftRouter.put('/files/:id', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser!.id;
    const id = Number(req.params.id);

    const existing = await safeDbQuery(async () => {
      const rows = await db.select().from(privateDraftFiles).where(eq(privateDraftFiles.id, id)).limit(1);
      return rows[0] ?? null;
    }, 'Gagal memeriksa draft.');

    // STRICT: Only the owner may edit (NO admin bypass)
    if (!existing || existing.ownerUserId !== userId) {
      res.status(403).json({ error: 'Akses ditolak: Draft pribadi hanya dapat diubah oleh pemiliknya.' });
      return;
    }

    const b = req.body ?? {};
    const title = b.title !== undefined ? String(b.title || '').trim() : existing.title;
    if (!title) {
      res.status(400).json({ error: 'Judul draft tidak boleh kosong.' });
      return;
    }

    const folderId =
      b.folder_id === null || b.folder_id === ''
        ? null
        : b.folder_id !== undefined && Number.isFinite(Number(b.folder_id))
          ? Number(b.folder_id)
          : existing.folderId;

    if (folderId) {
      const fCheck = await db
        .select({ id: privateDraftFolders.id })
        .from(privateDraftFolders)
        .where(and(eq(privateDraftFolders.id, folderId), eq(privateDraftFolders.ownerUserId, userId)))
        .limit(1);
      if (fCheck.length === 0) {
        res.status(403).json({ error: 'Folder tujuan tidak ditemukan atau bukan milik Anda.' });
        return;
      }
    }

    let contentEncrypted = existing.contentEncrypted;
    let encryptionIv = existing.encryptionIv;
    let encryptionTag = existing.encryptionTag;
    let fileSize = existing.fileSize;
    let plainNoteContent: string | undefined;

    if (existing.itemType === 'note' && b.content !== undefined) {
      const text = String(b.content ?? '');
      const enc = await encryptTextAesGcm(text);
      contentEncrypted = enc.cipherBase64;
      encryptionIv = enc.ivBase64;
      encryptionTag = enc.tagBase64;
      fileSize = Buffer.byteLength(text, 'utf8');
      plainNoteContent = text;
    }

    const now = getJakartaNowISO();
    const updated = await safeDbQuery(async () => {
      const [row] = await db
        .update(privateDraftFiles)
        .set({
          title,
          category: b.category !== undefined ? String(b.category || '').trim() : existing.category,
          folderId,
          notes: b.notes !== undefined ? (b.notes ? String(b.notes).trim() : null) : existing.notes,
          contentEncrypted,
          encryptionIv,
          encryptionTag,
          fileSize,
          updatedAt: now,
        })
        .where(and(eq(privateDraftFiles.id, id), eq(privateDraftFiles.ownerUserId, userId)))
        .returning();
      return row;
    }, 'Gagal memperbarui draft pribadi.');

    res.json({
      item: mapFileRow(updated, {
        owner_name: req.authUser!.fullName,
        note_content: plainNoteContent,
      }),
      message: 'Draft pribadi berhasil diperbarui.',
    });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

privateDraftRouter.delete('/files/:id', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser!.id;
    const id = Number(req.params.id);
    const existing = await safeDbQuery(async () => {
      const rows = await db.select().from(privateDraftFiles).where(eq(privateDraftFiles.id, id)).limit(1);
      return rows[0] ?? null;
    }, 'Gagal memeriksa draft.');

    if (!existing || existing.ownerUserId !== userId) {
      res.status(403).json({ error: 'Akses ditolak: Draft pribadi hanya dapat dihapus oleh pemiliknya.' });
      return;
    }

    await safeDbQuery(async () => {
      await db.delete(privateDraftFiles).where(and(eq(privateDraftFiles.id, id), eq(privateDraftFiles.ownerUserId, userId)));
    }, 'Gagal menghapus draft pribadi.');

    if (existing.storedPath) {
      await removeStoredFileIfExists(existing.storedPath);
    }

    res.json({ ok: true, message: 'Draft pribadi berhasil dihapus permanen.' });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

privateDraftRouter.get('/files/:id/content', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser!.id;
    const id = Number(req.params.id);
    const wantDownload = req.query.download === '1';

    const fileRow = await safeDbQuery(async () => {
      const rows = await db.select().from(privateDraftFiles).where(eq(privateDraftFiles.id, id)).limit(1);
      return rows[0] ?? null;
    }, 'Gagal memuat draft.');

    if (!fileRow) {
      res.status(404).json({ error: 'Draft tidak ditemukan.' });
      return;
    }

    const isOwner = fileRow.ownerUserId === userId;
    let canDownload = isOwner;
    if (!isOwner) {
      // STRICT: NO ADMIN BYPASS — only explicit recipient in private_draft_shares
      const shareRows = await safeDbQuery(async () => {
        return db
          .select()
          .from(privateDraftShares)
          .where(and(eq(privateDraftShares.fileId, id), eq(privateDraftShares.sharedWithUserId, userId)))
          .limit(1);
      }, 'Gagal memeriksa akses berbagi.');

      if (shareRows.length === 0) {
        res.status(403).json({ error: 'Akses ditolak: Dokumen ini bersifat privat dan hanya milik pengguna pembuatnya.' });
        return;
      }
      canDownload = shareRows[0].canDownload === 1;
    }

    if (wantDownload && !canDownload) {
      res.status(403).json({ error: 'Pemilik draft tidak mengaktifkan izin unduh untuk dokumen ini.' });
      return;
    }

    if (fileRow.itemType === 'note') {
      const content =
        fileRow.contentEncrypted && fileRow.encryptionIv && fileRow.encryptionTag
          ? await decryptTextAesGcm(fileRow.contentEncrypted, fileRow.encryptionIv, fileRow.encryptionTag)
          : '';

      if (wantDownload) {
        const safeName = sanitizeOriginalFilename(fileRow.fileName || `${fileRow.title}.txt`);
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.send(Buffer.from(content, 'utf8'));
        return;
      }

      res.json({
        item: mapFileRow(fileRow, { note_content: content, can_download: canDownload ? 1 : 0 }),
      });
      return;
    }

    if (!fileRow.storedPath) {
      res.status(404).json({ error: 'Berkas terenkripsi tidak ditemukan di penyimpanan.' });
      return;
    }
    const stored = await getStoredFileBuffer(fileRow.storedPath);
    if (!stored) {
      res.status(404).json({ error: 'Data berkas terenkripsi tidak ditemukan.' });
      return;
    }

    const plainBuffer =
      fileRow.encryptionIv && fileRow.encryptionTag
        ? await decryptBufferAesGcm(stored.buffer, fileRow.encryptionIv, fileRow.encryptionTag)
        : stored.buffer;

    const safeName = sanitizeOriginalFilename(fileRow.fileName || fileRow.title);
    res.setHeader('Content-Type', fileRow.mimeType || 'application/octet-stream');
    res.setHeader('Content-Disposition', `${wantDownload ? 'attachment' : 'inline'}; filename="${safeName}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(plainBuffer);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

privateDraftRouter.get('/share-candidates', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser!.id;
    const candidates = await safeDbQuery(async () => {
      return db
        .select({
          id: users.id,
          full_name: users.fullName,
          username: users.username,
          role_name: roles.name,
        })
        .from(users)
        .innerJoin(roles, eq(users.roleId, roles.id))
        .where(and(eq(users.isActive, 1), ne(users.id, userId)))
        .orderBy(asc(users.fullName));
    }, 'Gagal memuat daftar pengguna.');

    res.json({ users: candidates });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

privateDraftRouter.get('/files/:id/shares', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser!.id;
    const id = Number(req.params.id);
    const fileRows = await db.select().from(privateDraftFiles).where(eq(privateDraftFiles.id, id)).limit(1);
    const fileRow = fileRows[0];
    if (!fileRow || fileRow.ownerUserId !== userId) {
      res.status(403).json({ error: 'Akses ditolak: Hanya pemilik draft yang dapat melihat daftar berbagi.' });
      return;
    }

    const shares = await safeDbQuery(async () => {
      return db
        .select({
          id: privateDraftShares.id,
          shared_with_user_id: privateDraftShares.sharedWithUserId,
          full_name: users.fullName,
          username: users.username,
          role_name: roles.name,
          can_download: privateDraftShares.canDownload,
          created_at: privateDraftShares.createdAt,
        })
        .from(privateDraftShares)
        .innerJoin(users, eq(privateDraftShares.sharedWithUserId, users.id))
        .innerJoin(roles, eq(users.roleId, roles.id))
        .where(and(eq(privateDraftShares.fileId, id), eq(privateDraftShares.ownerUserId, userId)))
        .orderBy(asc(users.fullName));
    }, 'Gagal memuat daftar berbagi.');

    res.json({ shares });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

privateDraftRouter.post('/files/:id/shares', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser!.id;
    const id = Number(req.params.id);
    const targetUserId = Number(req.body?.shared_with_user_id);
    const canDownload = req.body?.can_download === 0 || req.body?.can_download === false ? 0 : 1;

    if (!Number.isFinite(targetUserId) || targetUserId === userId) {
      res.status(400).json({ error: 'Pilih pengguna penerima yang valid.' });
      return;
    }

    const fileRows = await db.select().from(privateDraftFiles).where(eq(privateDraftFiles.id, id)).limit(1);
    const fileRow = fileRows[0];
    if (!fileRow || fileRow.ownerUserId !== userId) {
      res.status(403).json({ error: 'Akses ditolak: Hanya pemilik draft yang dapat membagikan dokumen.' });
      return;
    }

    const targetRows = await db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.id, targetUserId), eq(users.isActive, 1)))
      .limit(1);
    if (targetRows.length === 0) {
      res.status(404).json({ error: 'Pengguna penerima tidak ditemukan atau tidak aktif.' });
      return;
    }

    const now = getJakartaNowISO();
    await safeDbQuery(async () => {
      await db
        .insert(privateDraftShares)
        .values({
          fileId: id,
          ownerUserId: userId,
          sharedWithUserId: targetUserId,
          canDownload,
          createdAt: now,
        })
        .onConflictDoUpdate({
          target: [privateDraftShares.fileId, privateDraftShares.sharedWithUserId],
          set: { canDownload },
        });
    }, 'Gagal membagikan draft pribadi.');

    res.status(201).json({ ok: true, message: 'Draft berhasil dibagikan kepada pengguna terpilih.' });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

privateDraftRouter.delete('/files/:id/shares/:shareUserId', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser!.id;
    const id = Number(req.params.id);
    const shareUserId = Number(req.params.shareUserId);

    const fileRows = await db.select().from(privateDraftFiles).where(eq(privateDraftFiles.id, id)).limit(1);
    const fileRow = fileRows[0];
    if (!fileRow || fileRow.ownerUserId !== userId) {
      res.status(403).json({ error: 'Akses ditolak: Hanya pemilik draft yang dapat mencabut akses berbagi.' });
      return;
    }

    await safeDbQuery(async () => {
      await db
        .delete(privateDraftShares)
        .where(
          and(
            eq(privateDraftShares.fileId, id),
            eq(privateDraftShares.ownerUserId, userId),
            eq(privateDraftShares.sharedWithUserId, shareUserId),
          ),
        );
    }, 'Gagal mencabut akses berbagi.');

    res.json({ ok: true, message: 'Akses berbagi berhasil dicabut.' });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

privateDraftRouter.get('/shared-with-me', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser!.id;
    const rows = await safeDbQuery(async () => {
      const joined = await db
        .select({
          file: privateDraftFiles,
          ownerName: users.fullName,
          canDownload: privateDraftShares.canDownload,
        })
        .from(privateDraftShares)
        .innerJoin(privateDraftFiles, eq(privateDraftShares.fileId, privateDraftFiles.id))
        .innerJoin(users, eq(privateDraftFiles.ownerUserId, users.id))
        .where(eq(privateDraftShares.sharedWithUserId, userId))
        .orderBy(desc(privateDraftShares.createdAt));

      return joined.map((r) =>
        mapFileRow(r.file, {
          owner_name: r.ownerName,
          is_shared: true,
          can_download: r.canDownload,
        }),
      );
    }, 'Gagal memuat daftar dokumen yang dibagikan kepada Anda.');

    res.json({ files: rows });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});
