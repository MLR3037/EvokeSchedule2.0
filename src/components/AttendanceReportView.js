import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, ExternalLink, FileText, RefreshCw, Save } from 'lucide-react';
import { applyEdits, isCorrected, removeSavedEdits, toInputTime } from '../services/AttendanceReport.js';

/**
 * Shows the attendance report saved for the selected day and lets staff correct
 * arrival and departure times. Unsaved edits live in the parent so they survive
 * switching tabs.
 */
const AttendanceReportView = ({ reportService, currentDate, version, edits, onEditsChange, onSavedElsewhere }) => {
  const [report, setReport] = useState(null);
  const [busy, setBusy] = useState('loading'); // '', 'loading', 'saving' or 'refreshing'
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const requestId = useRef(0);

  // Only the latest request may update the screen, so a slow one can't show the wrong day.
  const run = useCallback(async (kind, task) => {
    const id = ++requestId.current;
    setBusy(kind);
    setError('');
    setMessage('');
    try {
      const result = await task();
      if (id === requestId.current) setReport(result);
      return { result, isCurrent: id === requestId.current };
    } catch (err) {
      if (id === requestId.current) setError(err.message);
      return null;
    } finally {
      if (id === requestId.current) setBusy('');
    }
  }, []);

  useEffect(() => {
    setReport(null);
  }, [currentDate]);

  useEffect(() => {
    run('loading', () => reportService.loadReport(currentDate));
    const latest = requestId;
    return () => { latest.current++; };
  }, [reportService, currentDate, version, run]);

  const hasEdits = Object.keys(edits).length > 0;
  const rows = report ? applyEdits(report.rows, edits) : [];

  const handleEdit = (clientId, field, value) => {
    setMessage('');
    onEditsChange(current => ({ ...current, [clientId]: { ...current[clientId], [field]: value } }));
  };

  const handleSave = async () => {
    const outcome = await run('saving', () => reportService.saveEdits(currentDate, edits));
    if (!outcome) return;
    // Something else may have been typed since, if the tab was closed and reopened.
    onEditsChange(current => removeSavedEdits(current, edits));
    if (outcome.isCurrent) setMessage('Changes saved to SharePoint.');
    else onSavedElsewhere();
  };

  const handleRefresh = async () => {
    const outcome = await run('refreshing', () => reportService.refreshFromSavedSchedule(currentDate));
    if (outcome?.isCurrent) {
      setMessage(outcome.result ? 'Report rebuilt from the latest saved schedule.' : 'No schedule has been saved for this day yet.');
    }
  };

  const timeInput = (row, field, label) => (
    <input
      type="time"
      aria-label={`${label} for ${row.name}`}
      value={toInputTime(edits[row.clientId]?.[field] ?? row[field])}
      onChange={(e) => handleEdit(row.clientId, field, e.target.value)}
      disabled={busy !== ''}
      className={`px-2 py-1 border rounded text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 ${
        isCorrected(row, field) ? 'border-amber-400 bg-amber-50 font-medium' : 'border-gray-300'
      }`}
    />
  );

  return (
    <div className="bg-white rounded-lg shadow">
      <div className="p-6 border-b border-gray-200 flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="text-xl font-bold text-gray-900 flex items-center gap-2">
            <FileText className="w-5 h-5" />
            Attendance Report
          </h2>
          <p className="text-sm text-gray-600 mt-1">
            {currentDate.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })}
            {report?.meta.updatedAt && ` · Updated ${new Date(report.meta.updatedAt).toLocaleString()}`}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {report && (
            <a
              href={report.url}
              target="_blank"
              rel="noopener noreferrer"
              className="px-3 py-1.5 text-sm text-blue-700 hover:underline flex items-center gap-1.5"
            >
              <ExternalLink className="w-4 h-4" />
              Open in Excel
            </a>
          )}
          <button
            onClick={handleRefresh}
            disabled={busy !== ''}
            className="bg-gray-600 text-white px-3 py-1.5 rounded hover:bg-gray-700 disabled:opacity-50 flex items-center gap-1.5 text-sm"
          >
            <RefreshCw className={`w-4 h-4 ${busy === 'refreshing' ? 'animate-spin' : ''}`} />
            Rebuild from saved schedule
          </button>
          <button
            onClick={handleSave}
            disabled={busy !== '' || !hasEdits || !report}
            className="bg-blue-600 text-white px-3 py-1.5 rounded hover:bg-blue-700 disabled:opacity-50 flex items-center gap-1.5 text-sm"
          >
            <Save className="w-4 h-4" />
            {busy === 'saving' ? 'Saving...' : 'Save changes'}
          </button>
        </div>
      </div>

      <div className="p-6 space-y-4">
        {error && (
          <div role="alert" className="p-3 bg-red-50 border border-red-200 rounded text-sm text-red-800 flex items-start gap-2">
            <AlertCircle className="w-4 h-4 mt-0.5 flex-shrink-0" />
            {error}
          </div>
        )}
        {message && <div role="status" className="p-3 bg-green-50 border border-green-200 rounded text-sm text-green-800">{message}</div>}
        {hasEdits && report && !busy && (
          <div className="p-3 bg-amber-50 border border-amber-200 rounded text-sm text-amber-800">You have unsaved changes.</div>
        )}

        {busy === 'loading' && !report && <p className="text-sm text-gray-600">Loading report...</p>}
        {!busy && !error && !report && (
          <p className="text-sm text-gray-600">
            There is no report for this day yet. It is created automatically when the schedule is saved.
          </p>
        )}

        {report && (
          <>
            <p className="text-sm text-gray-600">
              Times come from the schedule. Change one if a client arrived late or left early; clear it to put the scheduled time back.
            </p>
            <div className="overflow-x-auto">
              <table className="min-w-full divide-y divide-gray-200 text-sm">
                <thead className="bg-gray-50">
                  <tr>
                    {['Client', 'Program', 'AM Staff', 'PM Staff', 'Status', 'Arrival Time', 'Departure Time', 'Notes'].map(header => (
                      <th key={header} className="px-3 py-2 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">{header}</th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-200">
                  {rows.map(row => (
                    <tr key={row.clientId}>
                      <td className="px-3 py-2 font-medium text-gray-900 whitespace-nowrap">{row.name}</td>
                      <td className="px-3 py-2 text-gray-600">{row.program}</td>
                      <td className="px-3 py-2 text-gray-600">{row.amStaff || '-'}</td>
                      <td className="px-3 py-2 text-gray-600">{row.pmStaff || '-'}</td>
                      <td className={`px-3 py-2 whitespace-nowrap ${row.status === 'Present' ? 'text-green-700' : 'text-red-700 font-medium'}`}>{row.status}</td>
                      <td className="px-3 py-2">{timeInput(row, 'arrival', 'Arrival time')}</td>
                      <td className="px-3 py-2">{timeInput(row, 'departure', 'Departure time')}</td>
                      <td className="px-3 py-2">
                        <input
                          type="text"
                          aria-label={`Notes for ${row.name}`}
                          value={row.notes}
                          onChange={(e) => handleEdit(row.clientId, 'notes', e.target.value)}
                          disabled={busy !== ''}
                          className="w-full min-w-[140px] px-2 py-1 border border-gray-300 rounded text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>
    </div>
  );
};

export default AttendanceReportView;
