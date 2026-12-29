import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import * as XLSX from 'xlsx';
import { Assignment, Schedule, Staff, Student } from './types';
import { buildReportRows, normalizeTime, readDayTimes, reportToWorkbook, toInputTime, workbookToReport } from './services/AttendanceReport';
import { AttendanceReportService } from './services/AttendanceReportService';
import AttendanceReportView from './components/AttendanceReportView';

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
