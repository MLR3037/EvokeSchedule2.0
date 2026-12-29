import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import * as XLSX from 'xlsx';
import { Assignment, Schedule, Staff, Student } from './types';
import { buildReportRows, normalizeTime, readDayTimes, reportToWorkbook, toInputTime, workbookToReport } from './services/AttendanceReport';
import { AttendanceReportService } from './services/AttendanceReportService';
import { SharePointService } from './services/SharePointService';
import AttendanceReportView from './components/AttendanceReportView';

jest.mock('@azure/msal-browser', () => ({ PublicClientApplication: jest.fn() }));

const date = new Date(2026, 11, 29, 12); // Tuesday
const staff = [
  new Staff({ id: 10, name: 'Tess Tech', role: 'RBT' }),
  new Staff({ id: 11, name: 'Bea Analyst', role: 'BCBA' })
];
const makeStudents = () => [
  new Student({ id: 1, name: 'Client A', program: 'Primary' }),
  new Student({ id: 2, name: 'Client B', program: 'Secondary', absentAM: true }),
  new Student({ id: 3, name: 'Client C', program: 'Primary', absentFullDay: true }),
  new Student({ id: 4, name: 'Client D', program: 'Primary', scheduledTuesday: false }),
  new Student({ id: 5, name: 'Client E', program: 'Secondary', amStartTime: '9:30 AM', recurringAbsentPM: { Tuesday: true } })
];
const schedule = new Schedule({
  date: '2026-12-29',
  assignments: [
    new Assignment({ staffId: 10, studentId: 1, session: 'AM', program: 'Primary' }),
    new Assignment({ staffId: 11, studentId: 1, session: 'PM', program: 'Primary' })
  ]
});
const build = (extra = {}) => buildReportRows({ schedule, students: makeStudents(), staff, date, ...extra });
const byId = (rows, id) => rows.find(row => row.clientId === id);

/** In-memory SharePoint document library that honours ETags. */
const makeSharePoint = () => {
  const sp = {
    siteUrl: 'https://example.test/sites/Demo', accessToken: 'token', files: {}, folders: new Set(), beforePut: null, putStatus: null,
    isAuthenticated: () => true,
    checkAuthentication: async () => true,
    getRequestDigest: async () => 'digest',
    loadSchedule: jest.fn(async () => Object.assign(new Schedule({ ...schedule }), { hasSavedRecord: true })),
    loadStaff: async () => staff,
    loadStudents: async () => makeStudents(),
    loadAttendanceForDate: jest.fn(async () => ({ staff: {}, students: { 3: { absentFullDay: true } } })),
    retryFetch: async (url, options) => {
      const path = decodeURIComponent(url.split('/_api/web/')[1]);
      const reply = (status, d) => ({ ok: status < 300, status, json: async () => ({ d }), arrayBuffer: async () => d });
      if (path.startsWith('DefaultDocumentLibrary')) return reply(200, { ServerRelativeUrl: '/sites/Demo/Shared Documents' });
      if (path === 'folders') { sp.folders.add(JSON.parse(options.body).ServerRelativeUrl); return reply(201, {}); }
      const target = path.match(/decodedurl='([^']+)'/)[1];
      if (path.includes('/Files/add')) {
        const name = `${target}/${path.match(/url='([^']+)',overwrite=false/)[1]}`;
        if (!sp.folders.has(target)) return reply(404);
        if (sp.files[name]) return reply(400);
        sp.files[name] = { version: 1, data: options.body };
        return reply(200, {});
      }
      if (path.startsWith('GetFolder')) return sp.folders.has(target) ? reply(200, { Exists: true }) : reply(404);
      const file = sp.files[target];
      if (!file) return reply(404);
      if (options.method === 'POST') {
        if (sp.putStatus) return reply(sp.putStatus);
        if (sp.beforePut) { const hook = sp.beforePut; sp.beforePut = null; hook(file); }
        if (options.headers['If-Match'] !== `"${file.version}"`) return reply(412);
        file.version++; file.data = options.body;
        return reply(204);
      }
      return path.endsWith('$value') ? reply(200, file.data) : reply(200, { ETag: `"${file.version}"` });
    }
  };
  return sp;
};
const FILE = '/sites/Demo/Shared Documents/Attendance Reports/Attendance_2026-12-29.xlsx';
const save = (service, now = new Date(2026, 11, 29, 8)) =>
  service.saveFromSchedule({ schedule, students: makeStudents(), staff, date, now });

beforeEach(() => {
  localStorage.clear();
  jest.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

test('times are normalized from typed text and Excel values', () => {
  expect(normalizeTime('8:45am')).toBe('8:45 AM');
  expect(normalizeTime('14:05')).toBe('2:05 PM');
  expect(normalizeTime('12:00 AM')).toBe('12:00 AM');
  expect(normalizeTime(0.4375)).toBe('10:30 AM');
  expect(normalizeTime('8:4')).toBe('');
  expect(normalizeTime('soon')).toBe('');
  expect(toInputTime('12:35 PM')).toBe('12:35');
  expect(toInputTime('12:05 AM')).toBe('00:05');
});

test('rows use schedule times, staff and absences', () => {
  const rows = build();
  expect(rows.map(row => row.clientId)).toEqual([1, 2, 3, 5]);
  expect(byId(rows, 1)).toMatchObject({ amStaff: 'Tess Tech', pmStaff: 'Bea Analyst', status: 'Present', arrival: '8:45 AM', departure: '3:00 PM' });
  expect(byId(rows, 2)).toMatchObject({ status: 'Absent AM', arrival: '12:00 PM', departure: '3:00 PM' });
  expect(byId(rows, 3)).toMatchObject({ status: 'Absent', arrival: '', departure: '' });
  expect(byId(rows, 5)).toMatchObject({ status: 'Present', arrival: '9:30 AM', departure: '11:30 AM' });
});

test('session times typed on the schedule screens for that day are used', () => {
  localStorage.setItem('evoke-schedule-lunch-2026-12-29', JSON.stringify({ 1: { amStart: '9:00 AM' } }));
  localStorage.setItem('evoke-schedule-lunch-live-2026-12-29', JSON.stringify({ '1-0': { amStart: '9:15 AM', pmEnd: '2:30 PM' } }));
  const rows = build({ dayTimes: readDayTimes(date) });
  expect(byId(rows, 1)).toMatchObject({ arrival: '9:00 AM', departure: '2:30 PM' });
  // Another computer without those entries keeps them.
  expect(byId(build({ previousRows: rows }), 1)).toMatchObject({ arrival: '9:00 AM', departure: '2:30 PM' });
});

test('corrections typed directly in Excel survive a rebuild', () => {
  const workbook = XLSX.read(reportToWorkbook({ dateStr: '2026-12-29', rows: build(), meta: {} }), { type: 'array' });
  const sheet = workbook.Sheets.Attendance;
  expect(sheet.F4.v).toBe('8:45 AM');
  sheet.F4 = { t: 'n', v: 0.4375, z: 'h:mm AM/PM' };
  sheet.H4 = { t: 's', v: 'Dentist' };
  const { rows } = workbookToReport(XLSX.write(workbook, { type: 'array', bookType: 'xlsx' }));
  expect(byId(build({ previousRows: rows }), 1)).toMatchObject({ arrival: '10:30 AM', departure: '3:00 PM', notes: 'Dentist' });
});

test('saving creates the folder and file, and later saves keep corrections', async () => {
  const sp = makeSharePoint();
  const service = new AttendanceReportService(sp);
  await save(service);
  expect(Object.keys(sp.files)).toEqual([FILE]);
  await service.saveEdits(date, { 1: { departure: '13:15' } });
  const report = await save(service);
  expect(byId(report.rows, 1)).toMatchObject({ arrival: '8:45 AM', departure: '1:15 PM' });
  const reset = await service.saveEdits(date, { 1: { departure: '' } });
  expect(byId(reset.rows, 1).departure).toBe('3:00 PM');
});

test('a change made by someone else during a save is not lost', async () => {
  const sp = makeSharePoint();
  const service = new AttendanceReportService(sp);
  await save(service);
  sp.beforePut = file => {
    const { rows, meta } = workbookToReport(file.data);
    byId(rows, 1).arrival = '9:20 AM';
    file.data = reportToWorkbook({ dateStr: '2026-12-29', rows, meta });
    file.version++;
  };
  const report = await service.saveEdits(date, { 2: { departure: '14:00' } });
  expect(byId(report.rows, 1).arrival).toBe('9:20 AM');
  expect(byId(report.rows, 2).departure).toBe('2:00 PM');
});

test('a report open in Excel gives a clear message', async () => {
  const sp = makeSharePoint();
  const service = new AttendanceReportService(sp);
  await save(service);
  sp.putStatus = 423;
  await expect(save(service)).rejects.toThrow('open in Excel');
});

test('daily refresh waits for 11 AM, uses the saved schedule and runs once', async () => {
  const sp = makeSharePoint();
  const service = new AttendanceReportService(sp);
  expect(await service.runDailyRefresh(new Date(2026, 11, 29, 10, 59))).toBe(false);
  expect(sp.loadSchedule).not.toHaveBeenCalled();
  expect(await service.runDailyRefresh(new Date(2026, 11, 29, 11, 0))).toBe(true);
  expect(sp.loadSchedule).toHaveBeenCalledTimes(1);
  expect(byId((await service.loadReport(date)).rows, 3).status).toBe('Absent');
  expect(await new AttendanceReportService(sp).runDailyRefresh(new Date(2026, 11, 29, 11, 5))).toBe(true);
  expect(sp.loadSchedule).toHaveBeenCalledTimes(1);
});

test('daily refresh writes nothing without a saved schedule or attendance data', async () => {
  const sp = makeSharePoint();
  const service = new AttendanceReportService(sp);
  const eleven = new Date(2026, 11, 29, 11);
  sp.loadSchedule.mockResolvedValueOnce(new Schedule({ date: '2026-12-29' }));
  expect(await service.runDailyRefresh(eleven)).toBe(false);
  sp.loadAttendanceForDate.mockResolvedValueOnce(null);
  await expect(service.runDailyRefresh(eleven)).rejects.toThrow('Could not load attendance');
  expect(sp.files).toEqual({});
});

test('the tab saves an edited departure time', async () => {
  const service = new AttendanceReportService(makeSharePoint());
  await save(service);
  const Harness = () => {
    const [edits, setEdits] = React.useState({});
    return <AttendanceReportView reportService={service} currentDate={date} version={0} edits={edits} onEditsChange={setEdits} />;
  };
  render(<Harness />);
  const input = await screen.findByLabelText('Departure time for Client A');
  expect(input.value).toBe('15:00');
  await waitFor(() => expect(input).not.toBeDisabled());
  fireEvent.change(input, { target: { value: '13:30' } });
  expect(screen.getByText('You have unsaved changes.')).toBeInTheDocument();
  await act(async () => { fireEvent.click(screen.getByText('Save changes')); });
  await screen.findByText('Changes saved to SharePoint.');
  expect(byId((await service.loadReport(date)).rows, 1).departure).toBe('1:30 PM');
});

describe('review fixes', () => {
  const eleven = new Date(2026, 11, 29, 11);
  const withStart = (amStartTime) => makeStudents().map(s => (s.id === 1 ? new Student({ ...s, amStartTime }) : s));
  const saveWith = (service, students) =>
    service.saveFromSchedule({ schedule, students, staff, date, now: new Date(2026, 11, 29, 8) });
  const quiet = () => ['warn', 'error'].forEach(level => jest.spyOn(console, level).mockImplementation(() => {}));

  test('1: a correction survives the schedule briefly matching it', async () => {
    const service = new AttendanceReportService(makeSharePoint());
    await save(service);
    await service.saveEdits(date, { 1: { arrival: '09:00' } });
    await saveWith(service, withStart('9:00 AM'));
    const report = await saveWith(service, withStart('9:30 AM'));
    expect(byId(report.rows, 1).arrival).toBe('9:00 AM');
    const reset = await service.saveEdits(date, { 1: { arrival: '' } });
    expect(byId(reset.rows, 1).arrival).toBe('9:30 AM');
    expect(byId((await saveWith(service, withStart('9:45 AM'))).rows, 1).arrival).toBe('9:45 AM');
  });

  test('2: a schedule saved during the 11 AM refresh is not overwritten', async () => {
    const sp = makeSharePoint();
    await save(new AttendanceReportService(sp));
    const newer = new Schedule({ date: '2026-12-29', assignments: [new Assignment({ staffId: 11, studentId: 1, session: 'AM', program: 'Primary' })] });
    let latest = schedule;
    sp.loadSchedule.mockImplementation(async () => Object.assign(new Schedule({ ...latest }), { hasSavedRecord: true }));
    sp.loadAttendanceForDate.mockImplementationOnce(async () => {
      latest = newer;
      await new AttendanceReportService(sp).saveFromSchedule({ schedule: newer, students: makeStudents(), staff, date, now: new Date(2026, 11, 29, 10, 59) });
      return { staff: {}, students: {} };
    });
    const service = new AttendanceReportService(sp);
    expect(await service.runDailyRefresh(eleven)).toBe(true);
    expect(byId((await service.loadReport(date)).rows, 1).amStaff).toBe('Bea Analyst');
  });

  test('3: loading a schedule strictly reports failures', async () => {
    quiet();
    const service = Object.create(SharePointService.prototype);
    Object.assign(service, { siteUrl: 'https://example.test', accessToken: 'token', isAuthenticated: () => true });
    service.retryFetch = async () => ({ ok: true, json: async () => ({ d: { results: [{ ID: 7 }] } }) });
    service.fetchAllPages = async () => { throw new Error('503'); };
    expect((await service.loadSchedule('2026-12-29')).assignments).toEqual([]);
    await expect(service.loadSchedule('2026-12-29', { strict: true })).rejects.toThrow('staff assignments');
    service.retryFetch = async () => ({ ok: false, status: 503, text: async () => '' });
    await expect(service.loadSchedule('2026-12-29', { strict: true })).rejects.toThrow('saved schedule');
  });

  test('3: a failed load leaves the report alone so it can be retried', async () => {
    const sp = makeSharePoint();
    const service = new AttendanceReportService(sp);
    await save(service);
    sp.loadSchedule.mockImplementationOnce(async (_, options) => {
      if (options?.strict) throw new Error('load failed');
      return Object.assign(new Schedule({ date: '2026-12-29' }), { hasSavedRecord: true });
    });
    await expect(service.runDailyRefresh(eleven)).rejects.toThrow('load failed');
    const report = await service.loadReport(date);
    expect(byId(report.rows, 1).amStaff).toBe('Tess Tech');
    expect(report.meta.dailyRefresh).toBeUndefined();
  });

  test('3: a partly saved schedule is rejected until its assignments match', async () => {
    quiet();
    const service = Object.create(SharePointService.prototype);
    Object.assign(service, { siteUrl: 'https://example.test', accessToken: 'token', isAuthenticated: () => true });
    const item = (StaffID, StudentID, Session) => ({ StaffID, StudentID, Session, Program: 'Primary' });
    const first = { staffId: 10, studentId: 1, session: 'AM', program: 'Primary' };
    const second = { staffId: 11, studentId: 1, session: 'PM', program: 'primary' };
    const record = { ID: 7, AssignmentsSummary: service.generateAssignmentsSummary([first, second, second]) };
    service.retryFetch = async () => ({ ok: true, json: async () => ({ d: { results: [record] } }) });
    const load = (items) => {
      service.fetchAllPages = async () => items;
      return service.loadSchedule('2026-12-29', { strict: true });
    };

    await expect(load([item(10, 1, 'AM')])).rejects.toThrow('did not finish');
    await expect(load([item(10, 1, 'AM'), item(12, 1, 'PM')])).rejects.toThrow('did not finish');
    expect((await load([item(11, 1, 'PM'), item(10, 1, 'AM')])).assignments).toHaveLength(2);

    // The schedule screen still opens a partial save, and older records still load.
    service.fetchAllPages = async () => [item(10, 1, 'AM')];
    expect((await service.loadSchedule('2026-12-29')).assignments).toHaveLength(1);
    record.AssignmentsSummary = '{"totalAssignments":2}';
    expect((await load([item(10, 1, 'AM')])).assignments).toHaveLength(1);
  });

  test('4: a refresh keeps the saved session times over older ones in this browser', async () => {
    const sp = makeSharePoint();
    const key = 'evoke-schedule-lunch-2026-12-29';
    localStorage.setItem(key, JSON.stringify({ 1: { amStart: '10:00 AM' } }));
    await save(new AttendanceReportService(sp));
    localStorage.setItem(key, JSON.stringify({ 1: { amStart: '9:00 AM' } }));
    const service = new AttendanceReportService(sp);
    await service.runDailyRefresh(eleven);
    expect(byId((await service.loadReport(date)).rows, 1).arrival).toBe('10:00 AM');
  });

  test('5: finishing a save keeps edits typed after reopening the tab', async () => {
    const service = new AttendanceReportService(makeSharePoint());
    await save(service);
    let finishSave;
    const realSave = service.saveEdits.bind(service);
    service.saveEdits = (...args) => new Promise(resolve => { finishSave = () => realSave(...args).then(resolve); });
    const Harness = () => {
      const [edits, setEdits] = React.useState({});
      const [open, setOpen] = React.useState(true);
      const [version, setVersion] = React.useState(0);
      return <>
        <button onClick={() => setOpen(value => !value)}>Toggle</button>
        {open && <AttendanceReportView reportService={service} currentDate={date} version={version} edits={edits} onEditsChange={setEdits} onSavedElsewhere={() => setVersion(v => v + 1)} />}
      </>;
    };
    render(<Harness />);
    const field = async (label) => {
      const input = await screen.findByLabelText(label);
      await waitFor(() => expect(input).not.toBeDisabled());
      return input;
    };
    fireEvent.change(await field('Departure time for Client A'), { target: { value: '13:30' } });
    fireEvent.click(screen.getByText('Save changes'));
    fireEvent.click(screen.getByText('Toggle'));
    fireEvent.click(screen.getByText('Toggle'));
    fireEvent.change(await field('Arrival time for Client A'), { target: { value: '09:10' } });
    await act(async () => { await finishSave(); });
    expect((await field('Arrival time for Client A')).value).toBe('09:10');
    expect((await field('Departure time for Client A')).value).toBe('13:30');
    expect(screen.getByText('You have unsaved changes.')).toBeInTheDocument();
  });

  test('6: clearing a session time on the schedule restores the default', async () => {
    const service = new AttendanceReportService(makeSharePoint());
    const key = 'evoke-schedule-lunch-2026-12-29';
    localStorage.setItem(key, JSON.stringify({ 1: { amStart: '9:00 AM' } }));
    expect(byId((await save(service)).rows, 1).arrival).toBe('9:00 AM');
    localStorage.setItem(key, JSON.stringify({ 1: { amStart: '' } }));
    expect(byId((await save(service)).rows, 1).arrival).toBe('8:45 AM');
  });

  test('reports saved by the first version still open and keep their corrections', () => {
    const rows = build().map(row => (row.clientId === 1 ? { ...row, arrival: '9:20 AM' } : row));
    const workbook = XLSX.read(reportToWorkbook({ dateStr: '2026-12-29', rows, meta: {} }), { type: 'array' });
    const grid = XLSX.utils.sheet_to_json(workbook.Sheets.Attendance, { header: 1, defval: '', blankrows: true });
    workbook.Sheets.Attendance = XLSX.utils.aoa_to_sheet(grid.map(cells => cells.slice(0, 15)));
    const old = workbookToReport(XLSX.write(workbook, { type: 'array', bookType: 'xlsx' }));
    expect(byId(build({ previousRows: old.rows }), 1)).toMatchObject({ arrival: '9:20 AM', arrivalCorrected: 'yes' });
  });
});
