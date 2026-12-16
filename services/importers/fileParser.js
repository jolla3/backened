// services/importers/fileParser.js
//
// Bounded CSV/XLSX parsing for the import engine. This module knows nothing
// about farmers; it returns headers and row objects so domain handlers can
// validate and reconcile.

const ExcelJS = require('exceljs');

const MAX_ROWS = 5000;
const MAX_HEADERS = 80;

class ImportFileError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

const cleanHeader = (value, index) =>
  String(value == null ? '' : value)
    .replace(/\uFEFF/g, '')
    .replace(/\s+/g, ' ')
    .trim() || `Column ${index + 1}`;

const uniqueHeaders = (rawHeaders) => {
  const seen = new Map();
  return rawHeaders.map((raw, index) => {
    const base = cleanHeader(raw, index);
    const count = seen.get(base) || 0;
    seen.set(base, count + 1);
    return count === 0 ? base : `${base} (${count + 1})`;
  });
};

const splitDelimitedLine = (line, delimiter) => {
  const cells = [];
  let current = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if (char === '"') {
      if (quoted && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        quoted = !quoted;
      }
    } else if (char === delimiter && !quoted) {
      cells.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  cells.push(current);
  return cells.map((cell) => cell.trim());
};

const detectDelimiter = (sample) => {
  const candidates = [',', ';', '\t'];
  let best = ',';
  let bestCount = -1;
  for (const delimiter of candidates) {
    const count = splitDelimitedLine(sample, delimiter).length;
    if (count > bestCount) {
      best = delimiter;
      bestCount = count;
    }
  }
  return best;
};

const parseCsv = (buffer) => {
  const text = buffer.toString('utf8').replace(/\uFEFF/g, '');
  if (!text.trim()) throw new ImportFileError('The uploaded file is empty');
  const lines = text.split(/\r\n|\n|\r/).filter((line) => line.trim().length > 0);
  if (lines.length < 2) {
    throw new ImportFileError('The file needs a header row and at least one data row');
  }
  const delimiter = detectDelimiter(lines[0]);
  const rawHeaders = splitDelimitedLine(lines[0], delimiter);
  if (rawHeaders.length > MAX_HEADERS) {
    throw new ImportFileError(`Too many columns (maximum ${MAX_HEADERS})`);
  }
  const headers = uniqueHeaders(rawHeaders);
  const rows = [];
  for (let i = 1; i < lines.length; i += 1) {
    if (rows.length >= MAX_ROWS) {
      throw new ImportFileError(`Too many rows (maximum ${MAX_ROWS})`);
    }
    const cells = splitDelimitedLine(lines[i], delimiter);
    if (cells.every((cell) => !String(cell).trim())) continue;
    const values = {};
    headers.forEach((header, index) => {
      values[header] = cells[index] == null ? '' : String(cells[index]).trim();
    });
    rows.push({ rowNumber: i + 1, values });
  }
  return { headers, rows, source: 'csv' };
};

const parseXlsx = async (buffer) => {
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(buffer);
  } catch (error) {
    throw new ImportFileError('The Excel file could not be read. Save it as .xlsx and try again.');
  }
  const worksheet =
    workbook.worksheets.find((sheet) => sheet.name.toLowerCase() !== 'instructions') ||
    workbook.worksheets[0];
  if (!worksheet) throw new ImportFileError('The workbook has no worksheet');

  let headerRowNumber = 0;
  let rawHeaders = [];
  worksheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    if (headerRowNumber) return;
    const values = [];
    row.eachCell({ includeEmpty: true }, (cell) => values.push(cell.text));
    if (values.some((value) => String(value).trim())) {
      headerRowNumber = rowNumber;
      rawHeaders = values;
    }
  });
  if (!headerRowNumber) throw new ImportFileError('The worksheet has no header row');
  if (rawHeaders.length > MAX_HEADERS) {
    throw new ImportFileError(`Too many columns (maximum ${MAX_HEADERS})`);
  }
  const headers = uniqueHeaders(rawHeaders);

  const rows = [];
  worksheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    if (rowNumber <= headerRowNumber) return;
    if (rows.length >= MAX_ROWS) {
      throw new ImportFileError(`Too many rows (maximum ${MAX_ROWS})`);
    }
    const values = {};
    let hasValue = false;
    headers.forEach((header, index) => {
      const cell = row.getCell(index + 1);
      // cell.text keeps formatted values, including account numbers stored as text.
      const text = String(cell.text == null ? '' : cell.text).trim();
      values[header] = text;
      if (text) hasValue = true;
    });
    if (hasValue) rows.push({ rowNumber, values });
  });

  return { headers, rows, source: 'xlsx' };
};

const parseImportFile = async ({ buffer, fileName }) => {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new ImportFileError('No file content was received');
  }
  const extension = String(fileName || '').toLowerCase().split('.').pop();
  if (!['csv', 'xlsx'].includes(extension)) {
    throw new ImportFileError('Only .xlsx and .csv files are supported');
  }
  const parsed = extension === 'csv' ? parseCsv(buffer) : await parseXlsx(buffer);
  if (!parsed.rows.length) {
    throw new ImportFileError('The file has no data rows');
  }
  return { ...parsed, source: extension };
};

module.exports = {
  parseImportFile,
  ImportFileError,
  MAX_ROWS,
  MAX_HEADERS,
};
