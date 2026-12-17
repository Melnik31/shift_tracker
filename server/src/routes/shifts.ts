import { Router } from 'express';
import crypto from 'crypto';
import multer from 'multer';
import { prisma } from '../db';
import { requireRole } from '../middleware/auth';
import { STATUS_VALUES, SESSION_TYPES } from '../types';
import { rejectIfLocked } from '../lib/payrollLock';
import { campusScopeFor, canAssignAcrossCampuses, employeeCampusMatch, NO_CAMPUS_ASSIGNED } from '../lib/campusScope';
import { subRowInScope, shiftInScope, cellValueInScope, fileUploadInScope, campusIdForSubRow } from '../lib/ownership';
import { uploadFile, deleteFile } from '../lib/storage';
import { approvedOffOn } from '../lib/timeOff';

const router = Router();
const CROSS_CAMPUS_FORBIDDEN = { error: 'Only Admin/CEO can assign coaches from other campuses.' };
// Campus scoping is enforced per-handler below via campusScopeFor/the
// lib/ownership.ts helpers: ADMIN/CEO see every Campus in the workspace,
// DIRECTOR/SENIOR_LEAD_INSTRUCTOR only their assigned Campus.
router.use(requireRole('DIRECTOR', 'SENIOR_LEAD_INSTRUCTOR', 'ADMIN', 'CEO'));

// Buffers the upload in memory instead of writing to local disk — the
// handler below streams that buffer straight to Supabase Storage
// (lib/storage.ts) once it's confirmed the cell exists and isn't locked.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
});

function isValidSessionType(sessionType: unknown): sessionType is string {
  return (SESSION_TYPES as readonly string[]).includes(sessionType as string);
}

function isBulkRowFilled(dataType: string, row: Record<string, unknown>): boolean {
  switch (dataType) {
    case 'TEXT':
      return typeof row.textValue === 'string' && row.textValue.trim() !== '';
    case 'BADGE':
      return typeof row.badgeLabel === 'string' && row.badgeLabel.trim() !== '';
    case 'STATUS':
      return typeof row.statusValue === 'string' && row.statusValue !== '';
    case 'LINK':
      return typeof row.linkUrl === 'string' && row.linkUrl.trim() !== '';
    case 'STAFF':
      // A Staff row with only "Staff needed" set (no coaches picked yet) still
      // creates the shift — that's exactly the "all spots open" case.
      return (Array.isArray(row.staffEmployeeIds) && row.staffEmployeeIds.length > 0) || typeof row.staffNeeded === 'number';
    case 'FILE':
      return row.hasFile === true;
    default:
      return false;
  }
}

const MAX_STAFF_NEEDED = 50;

// undefined = not sent (leave as is); null = toggle off; 1..50 = target headcount.
function parseStaffNeeded(value: unknown): { ok: true; value: number | null | undefined } | { ok: false } {
  if (value === undefined) return { ok: true, value: undefined };
  if (value === null) return { ok: true, value: null };
  if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_STAFF_NEEDED) return { ok: true, value };
  return { ok: false };
}
const STAFF_NEEDED_ERROR = { error: `staffNeeded must be a whole number from 1 to ${MAX_STAFF_NEEDED}, or null` };

function cellValueInclude() {
  return {
    staffAssignments: { include: { employee: { select: { id: true, name: true, preferredName: true } } } },
    fileUploads: true,
  } as const;
}

// GET /api/shifts?date=YYYY-MM-DD — all shift blocks for the caller's
// workspace on that date, narrowed to their Campus when restricted.
router.get('/', async (req, res) => {
  const workspaceId = req.session.workspaceId!;
  const scope = campusScopeFor(req);
  const date = String(req.query.date ?? '');
  if (!date) return res.status(400).json({ error: 'date query param (YYYY-MM-DD) is required' });

  const shifts = await prisma.shift.findMany({
    where: {
      workspaceId,
      date,
      ...(scope.restricted ? { subRow: { location: { section: { campusId: scope.campusId ?? NO_CAMPUS_ASSIGNED } } } } : {}),
    },
    include: { cellValues: { include: cellValueInclude() } },
    orderBy: { startTime: 'asc' },
  });
  res.json({ shifts });
});

// POST /api/shifts — creates a new shift block + an empty cell value for a sub-row.
router.post('/', async (req, res) => {
  const workspaceId = req.session.workspaceId!;
  const scope = campusScopeFor(req);
  const { subRowId, date, startTime, endTime, sessionType, blockId } = req.body ?? {};
  const subRow = await subRowInScope(subRowId, workspaceId, scope);
  if (!subRow) return res.status(404).json({ error: 'SubRow not found' });
  if (!date || !startTime || !endTime) return res.status(400).json({ error: 'date, startTime, endTime are required' });
  if (sessionType !== undefined && sessionType !== null && !isValidSessionType(sessionType)) {
    return res.status(400).json({ error: `sessionType must be one of ${SESSION_TYPES.join(', ')}` });
  }
  if (await rejectIfLocked(req, res, workspaceId, date)) return;

  // Optional blockId lets a caller (EditShiftBlockModal, adding a new
  // sibling row to an existing block mid-edit) join this Shift to that
  // block's overlap lane — see the Shift.blockId schema comment. The
  // ordinary per-row "+" button never sends one, so it stays standalone.
  const shift = await prisma.shift.create({
    data: { workspaceId, subRowId, date, startTime, endTime, sessionType: sessionType ?? null, blockId: typeof blockId === 'string' ? blockId : null },
  });
  const cellValue = await prisma.cellValue.create({ data: { shiftId: shift.id, subRowId } });
  const full = await prisma.shift.findUnique({
    where: { id: shift.id },
    include: { cellValues: { include: cellValueInclude() } },
  });
  res.status(201).json(full);
});

// POST /api/shifts/bulk — "New Shift Block": one date/startTime/endTime/
// sessionType shared across every SubRow under a Location, but one
// Shift+CellValue created per SubRow that actually had something entered.
// Rows are skipped (never overwritten) when the SubRow isn't in this
// workspace or nothing was entered — reported back per row rather than
// failing the request. Overlapping an existing shift on the same SubRow is
// allowed (e.g. a genuinely double-booked coach) — payroll review still
// flags it as an OVERLAPPING_SHIFTS exception for human review.
router.post('/bulk', async (req, res) => {
  const workspaceId = req.session.workspaceId!;
  const scope = campusScopeFor(req);
  const { date, startTime, endTime, sessionType, rows, allowCrossCampus } = req.body ?? {};
  if (!date || !startTime || !endTime) return res.status(400).json({ error: 'date, startTime, endTime are required' });
  if (allowCrossCampus === true && !canAssignAcrossCampuses(req)) return res.status(403).json(CROSS_CAMPUS_FORBIDDEN);
  if (sessionType !== undefined && sessionType !== null && !isValidSessionType(sessionType)) {
    return res.status(400).json({ error: `sessionType must be one of ${SESSION_TYPES.join(', ')}` });
  }
  if (!Array.isArray(rows) || rows.length === 0) return res.status(400).json({ error: 'rows must be a nonempty array' });
  if (await rejectIfLocked(req, res, workspaceId, date)) return;

  // One id shared by every Shift this call creates, regardless of how many
  // rows end up filled — lets the Matrix view align this practice into the
  // same overlap lane across every SubRow of the Location (see
  // client/src/lib/lanes.ts). Two separate bulk calls always get different
  // ids, even with identical/overlapping times — grouping is never inferred
  // from matching timestamps.
  const blockId = crypto.randomUUID();
  const created: { subRowId: string; shiftId: string; cellValueId: string }[] = [];
  const skipped: { subRowId: string; reason: string }[] = [];

  for (const row of rows) {
    const subRowId = row && typeof row === 'object' ? row.subRowId : undefined;
    if (!subRowId) {
      skipped.push({ subRowId: String(subRowId ?? ''), reason: 'subRowId is required' });
      continue;
    }

    const subRow = await subRowInScope(subRowId, workspaceId, scope);
    if (!subRow) {
      skipped.push({ subRowId, reason: 'SubRow not found' });
      continue;
    }
    if (!isBulkRowFilled(subRow.dataType, row)) {
      skipped.push({ subRowId, reason: 'Nothing entered' });
      continue;
    }
    if (row.statusValue !== undefined && row.statusValue !== null && row.statusValue !== '' && !STATUS_VALUES.includes(row.statusValue)) {
      skipped.push({ subRowId, reason: `statusValue must be one of ${STATUS_VALUES.join(', ')}` });
      continue;
    }

    const staffNeeded = parseStaffNeeded(row.staffNeeded);
    if (!staffNeeded.ok) {
      skipped.push({ subRowId, reason: STAFF_NEEDED_ERROR.error });
      continue;
    }
    if (typeof staffNeeded.value === 'number' && subRow.dataType !== 'STAFF') {
      skipped.push({ subRowId, reason: 'staffNeeded only applies to Staff fields' });
      continue;
    }

    const shift = await prisma.shift.create({ data: { workspaceId, subRowId, date, startTime, endTime, sessionType: sessionType ?? null, blockId } });
    const cellValue = await prisma.cellValue.create({
      data: {
        shiftId: shift.id,
        subRowId,
        ...(subRow.dataType === 'STAFF' && typeof staffNeeded.value === 'number' ? { staffNeeded: staffNeeded.value } : {}),
        ...(subRow.dataType === 'TEXT' ? { textValue: row.textValue } : {}),
        ...(subRow.dataType === 'BADGE' ? { badgeLabel: row.badgeLabel, badgeColor: row.badgeColor } : {}),
        ...(subRow.dataType === 'STATUS' ? { statusValue: row.statusValue } : {}),
        ...(subRow.dataType === 'LINK' ? { linkUrl: row.linkUrl, textValue: row.textValue } : {}),
      },
    });

    if (subRow.dataType === 'STAFF' && Array.isArray(row.staffEmployeeIds)) {
      const targetCampusId = await campusIdForSubRow(subRowId);
      const validEmployees = await prisma.employee.findMany({
        where: {
          id: { in: row.staffEmployeeIds },
          workspaceId,
          ...(allowCrossCampus === true ? {} : employeeCampusMatch(targetCampusId)),
          timeOffRequests: { none: approvedOffOn(date) },
        },
        select: { id: true },
      });
      const validIds = new Set(validEmployees.map((e) => e.id));
      for (const employeeId of row.staffEmployeeIds) {
        if (validIds.has(employeeId)) {
          await prisma.cellStaffAssignment.create({ data: { cellValueId: cellValue.id, employeeId } });
        }
      }
    }

    created.push({ subRowId, shiftId: shift.id, cellValueId: cellValue.id });
  }

  res.status(201).json({ created, skipped });
});

router.patch('/:id', async (req, res) => {
  const workspaceId = req.session.workspaceId!;
  const scope = campusScopeFor(req);
  const existing = await shiftInScope(req.params.id, workspaceId, scope);
  if (!existing) return res.status(404).json({ error: 'Shift not found' });

  const { startTime, endTime, sessionType, cancelled } = req.body ?? {};
  if (sessionType !== undefined && sessionType !== null && !isValidSessionType(sessionType)) {
    return res.status(400).json({ error: `sessionType must be one of ${SESSION_TYPES.join(', ')}` });
  }
  if (await rejectIfLocked(req, res, workspaceId, existing.date)) return;

  const shift = await prisma.shift.update({
    where: { id: existing.id },
    data: {
      ...(startTime !== undefined ? { startTime } : {}),
      ...(endTime !== undefined ? { endTime } : {}),
      ...(sessionType !== undefined ? { sessionType } : {}),
      ...(cancelled !== undefined ? { cancelled: Boolean(cancelled) } : {}),
    },
  });
  res.json(shift);
});

router.delete('/:id', async (req, res) => {
  const workspaceId = req.session.workspaceId!;
  const scope = campusScopeFor(req);
  const existing = await shiftInScope(req.params.id, workspaceId, scope);
  if (!existing) return res.status(404).json({ error: 'Shift not found' });
  if (await rejectIfLocked(req, res, workspaceId, existing.date)) return;

  const cellValues = await prisma.cellValue.findMany({ where: { shiftId: existing.id } });
  for (const cv of cellValues) {
    await prisma.fileUpload.deleteMany({ where: { cellValueId: cv.id } });
    await prisma.cellStaffAssignment.deleteMany({ where: { cellValueId: cv.id } });
  }
  await prisma.cellValue.deleteMany({ where: { shiftId: existing.id } });
  await prisma.shift.delete({ where: { id: existing.id } });
  res.json({ ok: true });
});

// ── Cell values ────────────────────────────────────────────────────────

router.patch('/cells/:id', async (req, res) => {
  const workspaceId = req.session.workspaceId!;
  const scope = campusScopeFor(req);
  const existing = await cellValueInScope(req.params.id, workspaceId, scope);
  if (!existing) return res.status(404).json({ error: 'Cell not found' });
  if (await rejectIfLocked(req, res, workspaceId, existing.shift.date)) return;

  const { textValue, badgeLabel, badgeColor, statusValue, linkUrl, staffEmployeeIds, allowCrossCampus } = req.body ?? {};
  if (allowCrossCampus === true && !canAssignAcrossCampuses(req)) return res.status(403).json(CROSS_CAMPUS_FORBIDDEN);

  if (statusValue !== undefined && statusValue !== null && !STATUS_VALUES.includes(statusValue)) {
    return res.status(400).json({ error: `statusValue must be one of ${STATUS_VALUES.join(', ')}` });
  }
  const staffNeeded = parseStaffNeeded(req.body?.staffNeeded);
  if (!staffNeeded.ok) return res.status(400).json(STAFF_NEEDED_ERROR);
  if (typeof staffNeeded.value === 'number' && existing.subRow.dataType !== 'STAFF') {
    return res.status(400).json({ error: 'staffNeeded only applies to Staff fields' });
  }

  await prisma.cellValue.update({
    where: { id: existing.id },
    data: {
      ...(staffNeeded.value !== undefined && existing.subRow.dataType === 'STAFF' ? { staffNeeded: staffNeeded.value } : {}),
      ...(textValue !== undefined ? { textValue } : {}),
      ...(badgeLabel !== undefined ? { badgeLabel } : {}),
      ...(badgeColor !== undefined ? { badgeColor } : {}),
      ...(statusValue !== undefined ? { statusValue } : {}),
      ...(linkUrl !== undefined ? { linkUrl } : {}),
    },
  });

  if (Array.isArray(staffEmployeeIds)) {
    const targetCampusId = await campusIdForSubRow(existing.subRowId);
    // Coaches already on this cell stay assignable even when they're from
    // another campus (an Admin/CEO put them there on purpose) — otherwise a
    // Director saving the shift would silently un-assign them, since this
    // handler replaces the whole set.
    const currentAssignments = await prisma.cellStaffAssignment.findMany({ where: { cellValueId: existing.id }, select: { employeeId: true, selfAssigned: true } });
    const currentIds = currentAssignments.map((a) => a.employeeId);
    // Coaches who picked this spot themselves keep that flag across an admin
    // re-save (this handler replaces the whole set), so they can still leave.
    const selfAssignedIds = new Set(currentAssignments.filter((a) => a.selfAssigned).map((a) => a.employeeId));
    const validEmployees = await prisma.employee.findMany({
      where: {
        id: { in: staffEmployeeIds },
        workspaceId,
        ...(allowCrossCampus === true ? {} : { OR: [employeeCampusMatch(targetCampusId), { id: { in: currentIds } }] }),
        timeOffRequests: { none: approvedOffOn(existing.shift.date) },
      },
      select: { id: true },
    });
    const validIds = new Set(validEmployees.map((e) => e.id));

    await prisma.cellStaffAssignment.deleteMany({ where: { cellValueId: existing.id } });
    for (const employeeId of staffEmployeeIds) {
      if (validIds.has(employeeId)) {
        await prisma.cellStaffAssignment.create({ data: { cellValueId: existing.id, employeeId, selfAssigned: selfAssignedIds.has(employeeId) } });
      }
    }
  }

  const full = await prisma.cellValue.findUnique({ where: { id: existing.id }, include: cellValueInclude() });
  res.json(full);
});

router.post('/cells/:id/files', upload.single('file'), async (req, res) => {
  const workspaceId = req.session.workspaceId!;
  const scope = campusScopeFor(req);
  const existing = await cellValueInScope(req.params.id, workspaceId, scope);
  if (!existing) return res.status(404).json({ error: 'Cell not found' });
  if (!req.file) return res.status(400).json({ error: 'file is required' });
  // The upload only lives in memory so far (multer.memoryStorage) — unlike
  // the old disk-storage version, a lock rejection here needs no cleanup:
  // nothing was ever written anywhere.
  if (await rejectIfLocked(req, res, workspaceId, existing.shift.date)) return;

  const { url } = await uploadFile(req.file.buffer, req.file.originalname, req.file.mimetype);
  const fileUpload = await prisma.fileUpload.create({
    data: { cellValueId: existing.id, filename: req.file.originalname, url },
  });
  res.status(201).json(fileUpload);
});

router.delete('/files/:id', async (req, res) => {
  const workspaceId = req.session.workspaceId!;
  const scope = campusScopeFor(req);
  const file = await fileUploadInScope(req.params.id, workspaceId, scope);
  if (!file) return res.status(404).json({ error: 'File not found' });
  if (await rejectIfLocked(req, res, workspaceId, file.cellValue.shift.date)) return;

  await deleteFile(file.url);
  await prisma.fileUpload.delete({ where: { id: file.id } });
  res.json({ ok: true });
});

export default router;
