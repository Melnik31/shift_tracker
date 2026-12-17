import { Router } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '../db';
import { requireEmployee } from '../middleware/auth';
import { approvedOffOn } from '../lib/timeOff';
import { isDateLocked } from '../lib/payrollLock';
import { employeeFitsStaffField } from '../lib/staffRoles';
import { addDaysStr, hasStarted, nowLocal, timeRangesOverlap } from '../lib/time';

// Open spots on Staff fields that have "Staff needed" set. A coach sees the
// spots on their own campus(es) (or every campus when they float) whose Staff
// field label matches one of their roles, and picks them first come first
// served. The employee id always comes from the session.
const router = Router();
router.use(requireEmployee);

const WINDOW_DAYS = 30;

const cellInclude = {
  subRow: { include: { location: { include: { section: true } } } },
  shift: true,
  staffAssignments: { select: { employeeId: true } },
} satisfies Prisma.CellValueInclude;

type CellWithContext = Prisma.CellValueGetPayload<{ include: typeof cellInclude }>;

interface Coach {
  id: string;
  roles: string[];
  campusIds: string[];
}

interface BusySlot {
  date: string;
  startTime: string;
  endTime: string;
  cellValueId: string;
}

type Verdict = 'OK' | 'NOT_ELIGIBLE' | 'ALREADY_ON' | 'FULL' | 'OVERLAP';

async function loadCoach(workspaceId: string, employeeId: string): Promise<Coach | null> {
  const e = await prisma.employee.findFirst({
    where: { id: employeeId, workspaceId },
    select: { id: true, roles: true, campuses: { select: { campusId: true } } },
  });
  return e ? { id: e.id, roles: e.roles, campusIds: e.campuses.map((c) => c.campusId) } : null;
}

async function loadBusySlots(db: Prisma.TransactionClient | typeof prisma, employeeId: string, from: string, to: string): Promise<BusySlot[]> {
  const rows = await db.cellStaffAssignment.findMany({
    where: { employeeId, cellValue: { shift: { cancelled: false, date: { gte: from, lte: to } } } },
    select: { cellValueId: true, cellValue: { select: { shift: { select: { date: true, startTime: true, endTime: true } } } } },
  });
  return rows.map((r) => ({ cellValueId: r.cellValueId, ...r.cellValue.shift }));
}

async function loadApprovedOff(db: Prisma.TransactionClient | typeof prisma, employeeId: string, from: string, to: string) {
  return db.timeOffRequest.findMany({
    where: { employeeId, status: 'APPROVED', endDate: { gte: from }, startDate: { lte: to } },
    select: { startDate: true, endDate: true },
  });
}

function judge(
  coach: Coach,
  cell: CellWithContext,
  busy: BusySlot[],
  off: { startDate: string; endDate: string }[]
): Verdict {
  const { shift, subRow } = cell;
  if (cell.staffNeeded == null || subRow.dataType !== 'STAFF') return 'NOT_ELIGIBLE';
  if (shift.cancelled || hasStarted(shift.date, shift.startTime)) return 'NOT_ELIGIBLE';
  // Floating coaches (no campus rows) belong to every campus.
  if (coach.campusIds.length > 0 && !coach.campusIds.includes(subRow.location.section.campusId)) return 'NOT_ELIGIBLE';
  if (!employeeFitsStaffField(coach.roles, subRow.label)) return 'NOT_ELIGIBLE';
  if (off.some((o) => o.startDate <= shift.date && o.endDate >= shift.date)) return 'NOT_ELIGIBLE';
  if (cell.staffAssignments.some((a) => a.employeeId === coach.id)) return 'ALREADY_ON';
  if (cell.staffAssignments.length >= cell.staffNeeded) return 'FULL';
  if (busy.some((b) => b.date === shift.date && timeRangesOverlap(b.startTime, b.endTime, shift.startTime, shift.endTime))) return 'OVERLAP';
  return 'OK';
}

// GET /api/my/open-shifts — open spots from now through the next 30 days.
router.get('/', async (req, res) => {
  const workspaceId = req.session.workspaceId!;
  const coach = await loadCoach(workspaceId, req.session.actorId!);
  if (!coach) return res.status(404).json({ error: 'Employee not found' });

  const from = nowLocal().date;
  const to = addDaysStr(from, WINDOW_DAYS);

  const cells = await prisma.cellValue.findMany({
    where: {
      staffNeeded: { not: null },
      shift: { workspaceId, cancelled: false, date: { gte: from, lte: to } },
      subRow: {
        dataType: 'STAFF',
        location: { section: { workspaceId, ...(coach.campusIds.length > 0 ? { campusId: { in: coach.campusIds } } : {}) } },
      },
      staffAssignments: { none: { employeeId: coach.id } },
    },
    include: cellInclude,
  });

  const [busy, off] = await Promise.all([loadBusySlots(prisma, coach.id, from, to), loadApprovedOff(prisma, coach.id, from, to)]);

  const spots = cells
    .map((cell) => ({ cell, verdict: judge(coach, cell, busy, off) }))
    .filter((x) => x.verdict === 'OK' || x.verdict === 'OVERLAP')
    .map(({ cell, verdict }) => ({
      cellValueId: cell.id,
      date: cell.shift.date,
      startTime: cell.shift.startTime,
      endTime: cell.shift.endTime,
      sessionType: cell.shift.sessionType,
      sectionName: cell.subRow.location.section.name,
      locationName: cell.subRow.location.name,
      fieldLabel: cell.subRow.label,
      needed: cell.staffNeeded!,
      filled: cell.staffAssignments.length,
      overlaps: verdict === 'OVERLAP',
    }))
    .sort((a, b) => a.date.localeCompare(b.date) || a.startTime.localeCompare(b.startTime));

  res.json({ spots });
});

class ClaimError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

// POST /api/my/open-shifts/:cellValueId/claim — instant pick-up. The cell row
// is locked for the transaction so two coaches can't both take the last spot.
router.post('/:cellValueId/claim', async (req, res) => {
  const workspaceId = req.session.workspaceId!;
  const coach = await loadCoach(workspaceId, req.session.actorId!);
  if (!coach) return res.status(404).json({ error: 'Employee not found' });
  const cellValueId = req.params.cellValueId;

  try {
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "CellValue" WHERE id = ${cellValueId} FOR UPDATE`;
      const cell = await tx.cellValue.findFirst({
        where: { id: cellValueId, shift: { workspaceId } },
        include: cellInclude,
      });
      if (!cell) throw new ClaimError(404, 'Shift not found');
      if (await isDateLocked(workspaceId, cell.shift.date)) throw new ClaimError(409, 'This date is in an approved payroll period.');

      const [busy, off] = await Promise.all([
        loadBusySlots(tx, coach.id, cell.shift.date, cell.shift.date),
        loadApprovedOff(tx, coach.id, cell.shift.date, cell.shift.date),
      ]);
      switch (judge(coach, cell, busy, off)) {
        case 'NOT_ELIGIBLE':
          throw new ClaimError(404, 'Shift not found');
        case 'ALREADY_ON':
          throw new ClaimError(409, "You're already on this shift.");
        case 'FULL':
          throw new ClaimError(409, 'This spot was just taken.');
        case 'OVERLAP':
          throw new ClaimError(409, 'You already have a shift at this time.');
      }
      await tx.cellStaffAssignment.create({ data: { cellValueId: cell.id, employeeId: coach.id, selfAssigned: true } });
    });
  } catch (err) {
    if (err instanceof ClaimError) return res.status(err.status).json({ error: err.message });
    throw err;
  }
  res.status(201).json({ ok: true });
});

// POST /api/my/open-shifts/:cellValueId/leave — drop a spot the coach picked
// themselves, until the shift starts. Admin-assigned spots can't be dropped.
router.post('/:cellValueId/leave', async (req, res) => {
  const workspaceId = req.session.workspaceId!;
  const employeeId = req.session.actorId!;
  const assignment = await prisma.cellStaffAssignment.findFirst({
    where: { cellValueId: req.params.cellValueId, employeeId, cellValue: { shift: { workspaceId } } },
    include: { cellValue: { include: { shift: true } } },
  });
  if (!assignment) return res.status(404).json({ error: 'Shift not found' });
  if (!assignment.selfAssigned) return res.status(403).json({ error: 'Only an admin can remove you from this shift.' });
  const { shift } = assignment.cellValue;
  if (hasStarted(shift.date, shift.startTime)) return res.status(409).json({ error: 'This shift has already started.' });
  if (await isDateLocked(workspaceId, shift.date)) return res.status(409).json({ error: 'This date is in an approved payroll period.' });

  await prisma.cellStaffAssignment.delete({ where: { id: assignment.id } });
  res.json({ ok: true });
});

export default router;
