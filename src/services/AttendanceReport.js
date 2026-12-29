import * as XLSX from 'xlsx';

/**
 * Daily attendance report: builds the rows from a saved schedule, and converts
 * them to and from the Excel workbook stored in SharePoint.
 *
 * The workbook is the only copy of the report. Hidden columns remember the times
 * the schedule supplied and which times a person corrected. A time typed directly
 * in Excel is recognized because it differs from the scheduled one. Corrections are
 * kept when the report is rebuilt.
 */

const REPORT_SHEET = 'Attendance';
const META_SHEET = '_meta';
const HEADER_ROW = 2; // zero-based; the title and a blank row come first

const COLUMNS = [
  { header: 'Client', key: 'name', width: 26 },
  { header: 'Program', key: 'program', width: 12 },
  { header: 'AM Staff', key: 'amStaff', width: 28 },
  { header: 'PM Staff', key: 'pmStaff', width: 28 },
  { header: 'Status', key: 'status', width: 18 },
  { header: 'Arrival Time', key: 'arrival', width: 13 },
  { header: 'Departure Time', key: 'departure', width: 15 },
  { header: 'Notes', key: 'notes', width: 36 },
  { header: 'Client ID', key: 'clientId', hidden: true },
  { header: 'Scheduled Arrival', key: 'autoArrival', hidden: true },
  { header: 'Scheduled Departure', key: 'autoDeparture', hidden: true },
  { header: 'AM Start', key: 'amStart', hidden: true },
  { header: 'AM End', key: 'amEnd', hidden: true },
  { header: 'PM Start', key: 'pmStart', hidden: true },
  { header: 'PM End', key: 'pmEnd', hidden: true },
  // Optional: reports saved by the first version don't have these columns.
  { header: 'Arrival Corrected', key: 'arrivalCorrected', hidden: true, optional: true },
  { header: 'Departure Corrected', key: 'departureCorrected', hidden: true, optional: true }
];

const TIME_KEYS = ['arrival', 'departure', 'autoArrival', 'autoDeparture', 'amStart', 'amEnd', 'pmStart', 'pmEnd'];
const SESSION_TIME_FIELDS = ['amStart', 'amEnd', 'pmStart', 'pmEnd'];

export const formatReportDate = (date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;

const formatMinutes = (total) => {
  const minutes = ((total % 1440) + 1440) % 1440;
  const hours = Math.floor(minutes / 60);
  return `${hours % 12 || 12}:${String(minutes % 60).padStart(2, '0')} ${hours < 12 ? 'AM' : 'PM'}`;
};

/** Convert typed text or an Excel time value to "h:mm AM/PM"; '' when it is not a time. */
export const normalizeTime = (value) => {
  if (typeof value === 'number') {
    return formatMinutes(Math.round((value % 1) * 1440));
  }
  const match = String(value ?? '').trim().match(/^(\d{1,2}):(\d{2})(?::\d{2})?\s*([ap])?\.?(?:m\.?)?$/i);
  if (!match) return '';
  let hours = Number(match[1]);
  const minutes = Number(match[2]);
  const half = match[3]?.toLowerCase();
  if (minutes > 59 || hours > 23 || (half && (hours < 1 || hours > 12))) return '';
  if (half) {
    hours = (hours % 12) + (half === 'p' ? 12 : 0);
  }
  return formatMinutes(hours * 60 + minutes);
};

/** "h:mm AM/PM" to the "HH:mm" that <input type="time"> uses. */
export const toInputTime = (value) => {
  const match = normalizeTime(value).match(/^(\d+):(\d+) (AM|PM)$/);
  if (!match) return '';
  const hours = (Number(match[1]) % 12) + (match[3] === 'PM' ? 12 : 0);
  return `${String(hours).padStart(2, '0')}:${match[2]}`;
};

/**
 * Session times typed for one day in the Schedule grid or Live View. Those screens
 * keep them in this browser only. The keys must match getStorageKey in
 * ScheduleGridView and LiveScheduleView. Schedule grid values win. A field that was
 * cleared, which those screens show as the default time, is returned as ''; a field
 * nobody touched here is left out.
 */
export const readDayTimes = (date, storage = window.localStorage) => {
  const day = new Date(date).toISOString().split('T')[0];
  const read = (key) => {
    try {
      return JSON.parse(storage.getItem(key)) || {};
    } catch {
      return {};
    }
  };
  const grid = read(`evoke-schedule-lunch-${day}`);
  const live = read(`evoke-schedule-lunch-live-${day}`);
  return (clientId) => {
    const times = {};
    SESSION_TIME_FIELDS.forEach(field => {
      const typed = [grid[clientId]?.[field], live[`${clientId}-0`]?.[field]]
        .find(value => value === '' || normalizeTime(value));
      if (typed !== undefined) times[field] = normalizeTime(typed);
    });
    return times;
  };
};

const getStaffNames = (student, session, schedule, students, staff) => {
  const forClient = (id) => schedule.assignments.filter(a => a.studentId === id && a.session === session);
  let assignments = forClient(student.id);
  if (assignments.length === 0 && student.isPaired() && student.isSmallGroup(session)) {
    // Clients in a 1:2 pair share staff, which may be recorded on the partner only.
    const partner = student.getPairedStudent(students);
    if (partner?.isSmallGroup(session)) assignments = forClient(partner.id);
  }
  const names = assignments.map(a => staff.find(s => s.id === a.staffId)?.name || a.staffName || 'Unknown');
  return [...new Set(names)].join(', ');
};

const getStatus = (student, recurring) => {
  const absentAM = student.absentFullDay || student.absentAM;
  const absentPM = student.absentFullDay || student.absentPM;
  const missedAM = absentAM && !recurring.absentAM;
  const missedPM = absentPM && !recurring.absentPM;
  const inAM = !absentAM && !recurring.absentAM;
  const inPM = !absentPM && !recurring.absentPM;
  if (!inAM && !inPM) return 'Absent';
  if (missedAM) return 'Absent AM';
  if (missedPM) return 'Absent PM';
  return 'Present';
};

/**
 * One row per client expected that day. `previousRows` is the report being
 * replaced: corrected times, notes and day-specific session times carry over.
 */
export const buildReportRows = ({ schedule, students, staff, date, dayTimes = () => ({}), previousRows = [] }) => {
  const previousById = new Map(previousRows.map(row => [String(row.clientId), row]));

  const rows = students
    .filter(student => {
      if (!student.isActive || !student.isScheduledForDay(date)) return false;
      const recurring = student.getRecurringAbsenceForDate(date);
      return !(recurring.absentAM && recurring.absentPM);
    })
    .map(student => {
      const previous = previousById.get(String(student.id));
      previousById.delete(String(student.id));

      const typedTimes = dayTimes(student.id);
      const custom = {};
      SESSION_TIME_FIELDS.forEach(field => {
        custom[field] = typedTimes[field] ?? previous?.[field] ?? '';
      });
      const defaults = student.getScheduleTimes();
      const timeFor = (field) => custom[field] || normalizeTime(defaults[field]);

      const inAM = student.isAvailableForSession('AM', date);
      const inPM = student.isAvailableForSession('PM', date);
      const autoArrival = inAM ? timeFor('amStart') : inPM ? timeFor('pmStart') : '';
      const autoDeparture = inPM ? timeFor('pmEnd') : inAM ? timeFor('amEnd') : '';

      return {
        clientId: student.id,
        name: student.name,
        program: student.program,
        amStaff: inAM ? getStaffNames(student, 'AM', schedule, students, staff) : '',
        pmStaff: inPM ? getStaffNames(student, 'PM', schedule, students, staff) : '',
        status: getStatus(student, student.getRecurringAbsenceForDate(date)),
        arrival: isCorrected(previous, 'arrival') ? previous.arrival : autoArrival,
        departure: isCorrected(previous, 'departure') ? previous.departure : autoDeparture,
        notes: previous?.notes || '',
        autoArrival,
        autoDeparture,
        ...custom,
        arrivalCorrected: isCorrected(previous, 'arrival') ? 'yes' : '',
        departureCorrected: isCorrected(previous, 'departure') ? 'yes' : ''
      };
    });

  // Never drop something a person typed, even if the client left the schedule.
  previousById.forEach(previous => {
    if (previous.notes || isCorrected(previous, 'arrival') || isCorrected(previous, 'departure')) {
      rows.push(previous);
    }
  });

  return rows.sort((a, b) => String(a.name).localeCompare(String(b.name)));
};

const autoTime = (row, field) => (field === 'arrival' ? row.autoArrival : row.autoDeparture);

/** True when a person set this time, even if the schedule has since changed to match it. */
export const isCorrected = (row, field) => {
  if (!row || !row[field]) return false;
  return row[`${field}Corrected`] === 'yes' || row[field] !== autoTime(row, field);
};

/** Apply edits from the app. Clearing a time puts the scheduled time back. */
export const applyEdits = (rows, edits) => rows.map(row => {
  const edit = edits[row.clientId];
  if (!edit) return row;
  const next = { ...row };
  ['arrival', 'departure'].forEach(field => {
    if (!(field in edit)) return;
    next[field] = normalizeTime(edit[field]) || autoTime(row, field);
    next[`${field}Corrected`] = next[field] !== autoTime(row, field) ? 'yes' : '';
  });
  if ('notes' in edit) next.notes = edit.notes;
  return next;
});

/** What is still unsaved in `current` once `saved` has been written. */
export const removeSavedEdits = (current, saved) => {
  const remaining = {};
  Object.entries(current).forEach(([clientId, edit]) => {
    const unsaved = Object.entries(edit).filter(([field, value]) => saved[clientId]?.[field] !== value);
    if (unsaved.length > 0) remaining[clientId] = Object.fromEntries(unsaved);
  });
  return remaining;
};

export const reportToWorkbook = ({ dateStr, rows, meta }) => {
  const [year, month, day] = dateStr.split('-').map(Number);
  const title = `Attendance Report - ${new Date(year, month - 1, day).toLocaleDateString('en-US', {
    weekday: 'long', year: 'numeric', month: 'long', day: 'numeric'
  })}`;
  const sheet = XLSX.utils.aoa_to_sheet([
    [title],
    [],
    COLUMNS.map(column => column.header),
    ...rows.map(row => COLUMNS.map(column => row[column.key] ?? ''))
  ]);
  sheet['!cols'] = COLUMNS.map(column => (column.hidden ? { hidden: true } : { wch: column.width }));

  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, REPORT_SHEET);
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(Object.entries(meta)), META_SHEET);
  workbook.Workbook = { Sheets: [{ Hidden: 0 }, { Hidden: 1 }] };
  return XLSX.write(workbook, { bookType: 'xlsx', type: 'array' });
};

export const workbookToReport = (data) => {
  const workbook = XLSX.read(data, { type: 'array' });
  const sheet = workbook.Sheets[REPORT_SHEET];
  const grid = sheet ? XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: '', blankrows: true }) : [];
  const headers = grid[HEADER_ROW] || [];
  const positions = COLUMNS.map(column => headers.indexOf(column.header));
  if (COLUMNS.some((column, index) => positions[index] === -1 && !column.optional)) {
    throw new Error('The existing attendance report has missing or renamed columns, so it was left unchanged.');
  }

  const rows = grid.slice(HEADER_ROW + 1)
    .map(cells => {
      const row = {};
      COLUMNS.forEach((column, index) => {
        const value = cells[positions[index]] ?? '';
        // Text that is not a time (such as "around 10") is still someone's entry, so keep it.
        row[column.key] = TIME_KEYS.includes(column.key) ? normalizeTime(value) || String(value).trim() : value;
      });
      ['arrival', 'departure'].forEach(field => {
        if (row[field]) return;
        // Cleared in Excel: put the scheduled time back.
        row[field] = autoTime(row, field);
        row[`${field}Corrected`] = '';
      });
      return row;
    })
    .filter(row => row.clientId !== '');

  const metaSheet = workbook.Sheets[META_SHEET];
  const meta = metaSheet ? Object.fromEntries(XLSX.utils.sheet_to_json(metaSheet, { header: 1 })) : {};
  return { rows, meta };
};
