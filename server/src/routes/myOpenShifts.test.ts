import { describe, it, expect, beforeEach } from 'vitest';
import { createApp } from '../app';
import { prisma } from '../db';
import { resetDb } from '../testUtils/resetDb';
import { signupAdmin, loginEmployee, createCampus, getDefaultCampus } from '../testUtils/authHelpers';
import { addDaysStr, nowLocal } from '../lib/time';

const app = createApp();

beforeEach(async () => {
  await resetDb();
});

type AdminAgent = Awaited<ReturnType<typeof signupAdmin>>['agent'];

const TOMORROW = addDaysStr(nowLocal().date, 1);

async function makeField(agent: AdminAgent, campusId: string, label = 'Goalie Coach', dataType = 'STAFF') {
  const section = (await agent.post('/api/layout/sections').send({ name: 'Ice', campusId })).body;
  const location = (await agent.post('/api/layout/locations').send({ sectionId: section.id, name: 'Rink A' })).body;
  return (await agent.post('/api/layout/subrows').send({ locationId: location.id, label, dataType })).body as { id: string };
}

async function makeCoach(agent: AdminAgent, name: string, pin: string, roles: string[], campusIds: string[]) {
  const e = await agent.post('/api/employees').send({ name, pin, roles, campusIds });
  if (e.status !== 201) throw new Error(`makeCoach failed: ${e.status} ${JSON.stringify(e.body)}`);
  return e.body as { id: string };
}

async function makeShift(
  agent: AdminAgent,
  subRowId: string,
  staffNeeded: number | null,
  over: { date?: string; startTime?: string; endTime?: string; row?: Record<string, unknown> } = {}
) {
  const { row, ...when } = over;
  const res = await agent.post('/api/shifts/bulk').send({
    date: TOMORROW,
    startTime: '17:00',
    endTime: '18:00',
    ...when,
    rows: [{ subRowId, ...(staffNeeded !== null ? { staffNeeded } : {}), ...row }],
  });
  if (res.status !== 201 || res.body.created.length !== 1) throw new Error(`makeShift failed: ${JSON.stringify(res.body)}`);
  return res.body.created[0] as { shiftId: string; cellValueId: string };
}

async function setup() {
  const admin = await signupAdmin(app, { workspaceCode: 'OPEN1' });
  const campus = await getDefaultCampus(admin.workspace.id);
  const field = await makeField(admin.agent, campus.id);
  return { admin, campus, field };
}

describe('staffNeeded on shifts (admin)', () => {
  it('saves on a STAFF cell, creates the shift with no coaches picked, and clears with null', async () => {
    const { admin, field } = await setup();
    const cell = await makeShift(admin.agent, field.id, 3);

    const day = (await admin.agent.get(`/api/shifts?date=${TOMORROW}`)).body.shifts;
    expect(day[0].cellValues[0].staffNeeded).toBe(3);
    expect(day[0].cellValues[0].staffAssignments).toHaveLength(0);

    const cleared = await admin.agent.patch(`/api/shifts/cells/${cell.cellValueId}`).send({ staffNeeded: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body.staffNeeded).toBeNull();

    const set = await admin.agent.patch(`/api/shifts/cells/${cell.cellValueId}`).send({ staffNeeded: 2 });
    expect(set.body.staffNeeded).toBe(2);
  });

  it('rejects bad values, and staffNeeded on a non-STAFF field', async () => {
    const { admin, campus, field } = await setup();
    const cell = await makeShift(admin.agent, field.id, 2);
    for (const bad of [0, -1, 51, 1.5, '3']) {
      expect((await admin.agent.patch(`/api/shifts/cells/${cell.cellValueId}`).send({ staffNeeded: bad })).status).toBe(400);
    }

    const text = await makeField(admin.agent, campus.id, 'Notes', 'TEXT');
    const bulk = await admin.agent.post('/api/shifts/bulk').send({
      date: TOMORROW,
      startTime: '17:00',
      endTime: '18:00',
      rows: [{ subRowId: text.id, textValue: 'hi', staffNeeded: 2 }],
    });
    expect(bulk.body.created).toHaveLength(0);
    expect(bulk.body.skipped[0].reason).toMatch(/Staff fields/);

    const textShift = (await admin.agent.post('/api/shifts/bulk').send({
      date: TOMORROW,
      startTime: '19:00',
      endTime: '20:00',
      rows: [{ subRowId: text.id, textValue: 'hi' }],
    })).body.created[0];
    expect((await admin.agent.patch(`/api/shifts/cells/${textShift.cellValueId}`).send({ staffNeeded: 2 })).status).toBe(400);
  });

  it('keeps selfAssigned on a coach who stays assigned after an admin re-save', async () => {
    const { admin, campus, field } = await setup();
    const a = await makeCoach(admin.agent, 'Goalie A', '1111', ['Goalie Coach'], [campus.id]);
    const cell = await makeShift(admin.agent, field.id, 2);
    const coach = await loginEmployee(app, 'OPEN1', '1111');
    expect((await coach.agent.post(`/api/my/open-shifts/${cell.cellValueId}/claim`)).status).toBe(201);

    const saved = await admin.agent.patch(`/api/shifts/cells/${cell.cellValueId}`).send({ staffEmployeeIds: [a.id] });
    expect(saved.body.staffAssignments[0].selfAssigned).toBe(true);
  });
});

describe('open shifts list (/api/my/open-shifts)', () => {
  it('shows a spot to a same-campus coach whose role matches', async () => {
    const { admin, campus, field } = await setup();
    await makeCoach(admin.agent, 'Goalie A', '1111', ['Goalie Coach'], [campus.id]);
    await makeShift(admin.agent, field.id, 2);
    const coach = await loginEmployee(app, 'OPEN1', '1111');

    const spots = (await coach.agent.get('/api/my/open-shifts')).body.spots;
    expect(spots).toHaveLength(1);
    expect(spots[0]).toMatchObject({ date: TOMORROW, startTime: '17:00', fieldLabel: 'Goalie Coach', needed: 2, filled: 0, overlaps: false });
  });

  it('hides it from other roles, other campuses, assigned coaches, and when full, cancelled or toggled off', async () => {
    const { admin, campus, field } = await setup();
    const other = await createCampus(admin.workspace.id, 'North');
    await makeCoach(admin.agent, 'Skater', '1111', ['Skater Coach'], [campus.id]);
    await makeCoach(admin.agent, 'Goalie North', '2222', ['Goalie Coach'], [other.id]);
    const assigned = await makeCoach(admin.agent, 'Goalie On It', '3333', ['Goalie Coach'], [campus.id]);
    await makeCoach(admin.agent, 'No Role', '4444', [], [campus.id]);
    const cell = await makeShift(admin.agent, field.id, 5);
    await admin.agent.patch(`/api/shifts/cells/${cell.cellValueId}`).send({ staffEmployeeIds: [assigned.id] });

    for (const pin of ['1111', '2222', '3333', '4444']) {
      const c = await loginEmployee(app, 'OPEN1', pin);
      expect((await c.agent.get('/api/my/open-shifts')).body.spots, pin).toHaveLength(0);
    }

    // Toggle off / full / cancelled for an otherwise eligible coach.
    await makeCoach(admin.agent, 'Goalie Free', '5555', ['Goalie Coach'], [campus.id]);
    const free = await loginEmployee(app, 'OPEN1', '5555');
    expect((await free.agent.get('/api/my/open-shifts')).body.spots).toHaveLength(1);

    await admin.agent.patch(`/api/shifts/cells/${cell.cellValueId}`).send({ staffNeeded: 1 }); // already has 1 → full
    expect((await free.agent.get('/api/my/open-shifts')).body.spots).toHaveLength(0);
    await admin.agent.patch(`/api/shifts/cells/${cell.cellValueId}`).send({ staffNeeded: 3 });
    expect((await free.agent.get('/api/my/open-shifts')).body.spots).toHaveLength(1);
    await admin.agent.patch(`/api/shifts/cells/${cell.cellValueId}`).send({ staffNeeded: null });
    expect((await free.agent.get('/api/my/open-shifts')).body.spots).toHaveLength(0);
    await admin.agent.patch(`/api/shifts/cells/${cell.cellValueId}`).send({ staffNeeded: 3 });
    const shift = await prisma.cellValue.findUniqueOrThrow({ where: { id: cell.cellValueId } });
    await admin.agent.patch(`/api/shifts/${shift.shiftId}`).send({ cancelled: true });
    expect((await free.agent.get('/api/my/open-shifts')).body.spots).toHaveLength(0);
  });

  it('hides it on approved time off, and a floating coach sees every campus', async () => {
    const { admin, campus, field } = await setup();
    const other = await createCampus(admin.workspace.id, 'North');
    const northField = await makeField(admin.agent, other.id);
    await makeCoach(admin.agent, 'Floater', '1111', ['Goalie Coach'], []);
    await makeCoach(admin.agent, 'Off', '2222', ['Goalie Coach'], [campus.id]);
    await makeShift(admin.agent, field.id, 2);
    await makeShift(admin.agent, northField.id, 2);

    const floater = await loginEmployee(app, 'OPEN1', '1111');
    expect((await floater.agent.get('/api/my/open-shifts')).body.spots).toHaveLength(2);

    const off = await loginEmployee(app, 'OPEN1', '2222');
    const req = (await off.agent.post('/api/my/time-off').send({ startDate: TOMORROW, endDate: TOMORROW })).body;
    await admin.agent.post(`/api/time-off/${req.id}/approve`);
    expect((await off.agent.get('/api/my/open-shifts')).body.spots).toHaveLength(0);
  });

  it('flags a spot that overlaps one of the coach\'s own shifts', async () => {
    const { admin, campus, field } = await setup();
    const a = await makeCoach(admin.agent, 'Goalie A', '1111', ['Goalie Coach'], [campus.id]);
    await makeShift(admin.agent, field.id, null, { row: { staffEmployeeIds: [a.id] } });
    const second = await makeField(admin.agent, campus.id);
    await makeShift(admin.agent, second.id, 2);

    const coach = await loginEmployee(app, 'OPEN1', '1111');
    const spots = (await coach.agent.get('/api/my/open-shifts')).body.spots;
    expect(spots).toHaveLength(1);
    expect(spots[0].overlaps).toBe(true);
  });
});

describe('claiming and leaving', () => {
  it('claims instantly, shows in My Shifts as leavable, and stops at the number needed', async () => {
    const { admin, campus, field } = await setup();
    await makeCoach(admin.agent, 'Goalie A', '1111', ['Goalie Coach'], [campus.id]);
    await makeCoach(admin.agent, 'Goalie B', '2222', ['Goalie Coach'], [campus.id]);
    const cell = await makeShift(admin.agent, field.id, 1);
    const a = await loginEmployee(app, 'OPEN1', '1111');
    const b = await loginEmployee(app, 'OPEN1', '2222');

    expect((await a.agent.post(`/api/my/open-shifts/${cell.cellValueId}/claim`)).status).toBe(201);
    const mine = (await a.agent.get(`/api/my/shifts?range=upcoming&date=${TOMORROW}`)).body;
    const shifts = JSON.stringify(mine);
    expect(shifts).toContain(cell.cellValueId);
    expect(shifts).toContain('"canLeave":true');

    const late = await b.agent.post(`/api/my/open-shifts/${cell.cellValueId}/claim`);
    expect(late.status).toBe(409);
    expect(late.body.error).toMatch(/just taken/);
    expect((await a.agent.post(`/api/my/open-shifts/${cell.cellValueId}/claim`)).status).toBe(409); // already on it
  });

  it('lets exactly one of several simultaneous coaches take the last spot', async () => {
    const { admin, campus, field } = await setup();
    const pins = ['1111', '2222', '3333', '4444'];
    for (const [i, pin] of pins.entries()) await makeCoach(admin.agent, `Goalie ${i}`, pin, ['Goalie Coach'], [campus.id]);
    const cell = await makeShift(admin.agent, field.id, 1);
    const coaches = await Promise.all(pins.map((pin) => loginEmployee(app, 'OPEN1', pin)));

    const results = await Promise.all(coaches.map((c) => c.agent.post(`/api/my/open-shifts/${cell.cellValueId}/claim`)));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(3);
    expect(await prisma.cellStaffAssignment.count({ where: { cellValueId: cell.cellValueId } })).toBe(1);
  });

  it('404s ineligible coaches and past shifts, and 409s an overlapping pick', async () => {
    const { admin, campus, field } = await setup();
    const other = await createCampus(admin.workspace.id, 'North');
    const a = await makeCoach(admin.agent, 'Goalie A', '1111', ['Goalie Coach'], [campus.id]);
    await makeCoach(admin.agent, 'Skater', '2222', ['Skater Coach'], [campus.id]);
    await makeCoach(admin.agent, 'Goalie North', '3333', ['Goalie Coach'], [other.id]);
    const cell = await makeShift(admin.agent, field.id, 2);
    for (const pin of ['2222', '3333']) {
      const c = await loginEmployee(app, 'OPEN1', pin);
      expect((await c.agent.post(`/api/my/open-shifts/${cell.cellValueId}/claim`)).status, pin).toBe(404);
    }
    expect((await (await loginEmployee(app, 'OPEN1', '1111')).agent.post('/api/my/open-shifts/nope/claim')).status).toBe(404);

    const past = await makeShift(admin.agent, field.id, 2, { date: '2020-01-01' });
    const coach = await loginEmployee(app, 'OPEN1', '1111');
    expect((await coach.agent.post(`/api/my/open-shifts/${past.cellValueId}/claim`)).status).toBe(404);

    // Overlap with a shift the coach already works.
    const second = await makeField(admin.agent, campus.id);
    await makeShift(admin.agent, second.id, null, { row: { staffEmployeeIds: [a.id] } });
    const clash = await coach.agent.post(`/api/my/open-shifts/${cell.cellValueId}/claim`);
    expect(clash.status).toBe(409);
    expect(clash.body.error).toMatch(/already have a shift/);
  });

  it('lets a coach leave a spot they picked, reopening it, but not an admin-assigned one', async () => {
    const { admin, campus, field } = await setup();
    await makeCoach(admin.agent, 'Goalie A', '1111', ['Goalie Coach'], [campus.id]);
    await makeCoach(admin.agent, 'Goalie B', '2222', ['Goalie Coach'], [campus.id]);
    const cell = await makeShift(admin.agent, field.id, 1);
    const coachA = await loginEmployee(app, 'OPEN1', '1111');
    const coachB = await loginEmployee(app, 'OPEN1', '2222');

    await coachA.agent.post(`/api/my/open-shifts/${cell.cellValueId}/claim`);
    expect((await coachB.agent.get('/api/my/open-shifts')).body.spots).toHaveLength(0);
    expect((await coachA.agent.post(`/api/my/open-shifts/${cell.cellValueId}/leave`)).status).toBe(200);
    expect((await coachB.agent.get('/api/my/open-shifts')).body.spots).toHaveLength(1);

    // Admin puts B on it: B can't walk away from an assigned shift.
    const bId = (await prisma.employee.findFirstOrThrow({ where: { name: 'Goalie B' } })).id;
    await admin.agent.patch(`/api/shifts/cells/${cell.cellValueId}`).send({ staffEmployeeIds: [bId] });
    expect((await coachB.agent.post(`/api/my/open-shifts/${cell.cellValueId}/leave`)).status).toBe(403);
  });

  it("won't let a coach leave once the shift has started", async () => {
    const { admin, campus, field } = await setup();
    const a = await makeCoach(admin.agent, 'Goalie A', '1111', ['Goalie Coach'], [campus.id]);
    const cell = await makeShift(admin.agent, field.id, 2, { date: nowLocal().date, startTime: '00:00', endTime: '23:59' });
    await prisma.cellStaffAssignment.create({ data: { cellValueId: cell.cellValueId, employeeId: a.id, selfAssigned: true } });
    const coach = await loginEmployee(app, 'OPEN1', '1111');
    const res = await coach.agent.post(`/api/my/open-shifts/${cell.cellValueId}/leave`);
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/already started/);
  });

  it('rejects an admin session', async () => {
    const { admin } = await setup();
    expect((await admin.agent.get('/api/my/open-shifts')).status).toBe(401);
  });
});
