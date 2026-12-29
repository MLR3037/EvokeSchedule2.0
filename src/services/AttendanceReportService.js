import { Student } from '../types/index.js';
import {
  applyEdits,
  buildReportRows,
  formatReportDate,
  readDayTimes,
  reportToWorkbook,
  workbookToReport
} from './AttendanceReport.js';

export const REPORT_FOLDER = 'Attendance Reports';
export const DAILY_REFRESH_HOUR = 11; // local time

const MAX_WRITE_ATTEMPTS = 4;
const UNCHANGED = Symbol('unchanged');
const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const isPastRefreshTime = (now) => now.getHours() >= DAILY_REFRESH_HOUR;

/** Stores one attendance workbook per day in the SharePoint site's document library. */
export class AttendanceReportService {
  constructor(sharePointService) {
    this.sharePoint = sharePointService;
    this.folderPath = null;
    this.queue = Promise.resolve();
  }

  /** Read a day's report, or null when there isn't one yet. */
  async loadReport(date) {
    await this.ensureSignedIn();
    return this.readFile(formatReportDate(date));
  }

  /** Build or rebuild a day's report from the schedule that was just saved. */
  saveFromSchedule({ schedule, students, staff, date, now = new Date() }) {
    const dayTimes = readDayTimes(date);
    return this.enqueue(() => this.updateFile(formatReportDate(date), existing =>
      this.buildReport({ schedule, students, staff, date, now, dayTimes, existing })));
  }

  /**
   * Rebuild a day's report from the most recent schedule save in SharePoint, or
   * return null when nothing has been saved. The schedule is loaded after the report
   * is read, so if another computer saves meanwhile, the write is refused and
   * updateFile starts over with the newer schedule.
   */
  refreshFromSavedSchedule(date, now = new Date(), { onlyIfDue = false } = {}) {
    return this.enqueue(() => this.updateFile(formatReportDate(date), async existing => {
      if (onlyIfDue && existing?.meta.dailyRefresh === 'done') return UNCHANGED;
      const source = await this.loadSavedSchedule(date);
      if (!source) return null;
      // The report already holds the session times from the last save. This browser's
      // own copy may be older, so it is only used when there is no report yet.
      const dayTimes = existing ? undefined : readDayTimes(date);
      return this.buildReport({ ...source, date, now, dayTimes, existing });
    }));
  }

  buildReport({ schedule, students, staff, date, now, dayTimes, existing }) {
    const coversDailyRefresh = isPastRefreshTime(now) && formatReportDate(date) === formatReportDate(now);
    return {
      rows: buildReportRows({ schedule, students, staff, date, dayTimes, previousRows: existing?.rows }),
      meta: {
        ...existing?.meta,
        updatedAt: now.toISOString(),
        ...(coversDailyRefresh ? { dailyRefresh: 'done' } : {})
      }
    };
  }

  async loadSavedSchedule(date) {
    const schedule = await this.sharePoint.loadSchedule(date, { strict: true });
    if (!schedule.hasSavedRecord) return null;

    const [staff, students, attendance] = await Promise.all([
      this.sharePoint.loadStaff(),
      this.sharePoint.loadStudents(),
      this.sharePoint.loadAttendanceForDate(date)
    ]);
    // null means the lookup failed. Carrying on would mark absent clients as present.
    if (!attendance) throw new Error('Could not load attendance for the report.');

    const studentsForDay = students.map(student => {
      const day = attendance.students[student.id];
      return new Student({
        ...student,
        absentAM: day?.absentAM || false,
        absentPM: day?.absentPM || false,
        absentFullDay: day?.absentFullDay || false
      });
    });
    return { schedule, students: studentsForDay, staff };
  }

  /**
   * The 11 AM refresh. Every open copy of the app calls this, so the workbook records
   * that it happened. Returns true once nothing more is needed today.
   */
  async runDailyRefresh(now = new Date()) {
    const day = now.getDay();
    if (day === 0 || day === 6) return true;
    if (!isPastRefreshTime(now)) return false;

    // Midday keeps the date the same in UTC, which the saved session times are keyed by.
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12);
    return (await this.refreshFromSavedSchedule(today, now, { onlyIfDue: true })) !== null;
  }

  /** Save corrections from the Attendance Report tab, keyed by client ID. */
  saveEdits(date, edits) {
    return this.enqueue(() => this.updateFile(formatReportDate(date), existing => {
      if (!existing) throw new Error('This attendance report no longer exists in SharePoint.');
      return {
        rows: applyEdits(existing.rows, edits),
        meta: { ...existing.meta, updatedAt: new Date().toISOString() }
      };
    }));
  }

  // --- SharePoint files ---

  enqueue(task) {
    const result = this.queue.then(task);
    this.queue = result.catch(() => {});
    return result;
  }

  async ensureSignedIn() {
    if (this.sharePoint.isAuthenticated()) return;
    if (!(await this.sharePoint.checkAuthentication())) {
      throw new Error('Your sign-in has expired. Please refresh the page and sign in again.');
    }
  }

  async request(path, { method = 'GET', headers = {}, body } = {}) {
    const response = await this.sharePoint.retryFetch(`${this.sharePoint.siteUrl}/_api/web/${path}`, {
      method,
      cache: 'no-store',
      headers: {
        'Accept': 'application/json;odata=verbose',
        'Authorization': `Bearer ${this.sharePoint.accessToken}`,
        ...(method === 'POST' ? { 'X-RequestDigest': await this.sharePoint.getRequestDigest() } : {}),
        ...headers
      },
      body
    });
    return response;
  }

  async fail(response, action) {
    if (response.status === 423) {
      throw new Error('The attendance report is open in Excel. Close it there, then try again.');
    }
    if (response.status === 401 || response.status === 403) {
      throw new Error(`SharePoint did not allow the app to ${action} (${response.status}). Check access to the Documents library.`);
    }
    throw new Error(`SharePoint could not ${action} (${response.status}).`);
  }

  static pathArgument(path) {
    return encodeURIComponent(path.replace(/'/g, "''"));
  }

  async getFolderPath() {
    if (!this.folderPath) {
      const response = await this.request('DefaultDocumentLibrary/RootFolder?$select=ServerRelativeUrl');
      if (!response.ok) await this.fail(response, 'find the Documents library');
      this.folderPath = `${(await response.json()).d.ServerRelativeUrl}/${REPORT_FOLDER}`;
    }
    return this.folderPath;
  }

  async ensureFolder(folderPath) {
    const lookup = `GetFolderByServerRelativePath(decodedurl='${AttendanceReportService.pathArgument(folderPath)}')?$select=Exists`;
    const folderExists = async () => {
      const response = await this.request(lookup);
      if (response.ok) return (await response.json()).d.Exists !== false;
      if (response.status === 404) return false;
      return this.fail(response, 'open the Attendance Reports folder');
    };
    if (await folderExists()) return;
    const created = await this.request('folders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json;odata=verbose' },
      body: JSON.stringify({ __metadata: { type: 'SP.Folder' }, ServerRelativeUrl: folderPath })
    });
    // Another copy of the app may have created it a moment earlier.
    if (!created.ok && !(await folderExists())) await this.fail(created, 'create the Attendance Reports folder');
  }

  async readFile(dateStr) {
    const filePath = `${await this.getFolderPath()}/Attendance_${dateStr}.xlsx`;
    const file = `GetFileByServerRelativePath(decodedurl='${AttendanceReportService.pathArgument(filePath)}')`;

    // The version is read before the content, so a change in between is caught on save.
    const info = await this.request(`${file}?$select=ETag`);
    if (info.status === 404) return null;
    if (!info.ok) await this.fail(info, 'open the attendance report');
    const etag = (await info.json()).d.ETag;

    const content = await this.request(`${file}/$value`);
    if (!content.ok) await this.fail(content, 'open the attendance report');
    return {
      ...workbookToReport(new Uint8Array(await content.arrayBuffer())),
      etag,
      url: `${new URL(this.sharePoint.siteUrl).origin}${encodeURI(filePath)}?web=1`
    };
  }

  /**
   * Read, change and write a report, starting over if someone else saved it meanwhile.
   * `change` may return null to give up, or UNCHANGED to keep the report as it is.
   */
  async updateFile(dateStr, change) {
    await this.ensureSignedIn();
    const folderPath = await this.getFolderPath();
    const fileName = `Attendance_${dateStr}.xlsx`;

    for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt++) {
      const existing = await this.readFile(dateStr);
      const changed = await change(existing);
      if (changed === null) return null;
      if (changed === UNCHANGED) return existing;
      const body = reportToWorkbook({ dateStr, ...changed });

      let response;
      if (existing) {
        response = await this.request(
          `GetFileByServerRelativePath(decodedurl='${AttendanceReportService.pathArgument(`${folderPath}/${fileName}`)}')/$value`,
          { method: 'POST', headers: { 'X-HTTP-Method': 'PUT', 'If-Match': existing.etag, 'Content-Type': XLSX_TYPE }, body }
        );
      } else {
        await this.ensureFolder(folderPath);
        response = await this.request(
          `GetFolderByServerRelativePath(decodedurl='${AttendanceReportService.pathArgument(folderPath)}')/Files/add(url='${fileName}',overwrite=false)`,
          { method: 'POST', headers: { 'Content-Type': XLSX_TYPE }, body }
        );
      }

      if (response.ok) return this.readFile(dateStr);
      const changedMeanwhile = existing
        ? response.status === 412 || response.status === 409
        : (response.status === 400 || response.status === 409) && (await this.readFile(dateStr)) !== null;
      if (!changedMeanwhile) await this.fail(response, 'save the attendance report');
    }
    throw new Error('The attendance report kept changing while it was being saved. Please try again.');
  }
}
