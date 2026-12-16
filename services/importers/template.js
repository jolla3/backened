// services/importers/template.js
const ExcelJS = require('exceljs');

const HEADERS = [
  { header: 'Farmer Code', key: 'farmerCode', width: 16, required: true },
  { header: 'Full Name', key: 'name', width: 28, required: true },
  { header: 'Phone', key: 'phone', width: 16, required: true },
  { header: 'Location', key: 'location', width: 20 },
  { header: 'Branch', key: 'branchId', width: 14 },
  { header: 'Zone', key: 'zoneName', width: 16 },
  { header: 'Bank Name', key: 'bankName', width: 20 },
  { header: 'Account Number', key: 'accountNumber', width: 22 },
  { header: 'Active', key: 'active', width: 10 },
];

const buildFarmerTemplate = () => {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Dairy Hub';
  workbook.created = new Date();

  const instructions = workbook.addWorksheet('Instructions');
  instructions.columns = [{ width: 100 }];
  const lines = [
    'Dairy Hub — Farmer Import Template',
    '',
    '1. Enter one farmer per row on the Farmers sheet. Do not rename the header cells.',
    '2. Farmer Code, Full Name and Phone are required.',
    '3. Farmer Code must be unique inside this cooperative. Existing codes are skipped, not overwritten.',
    '4. Phone numbers should contain 9 to 15 digits. A leading + is allowed.',
    '5. Bank Name and Account Number must be supplied together.',
    '6. Zone must match an existing zone name in this cooperative when zones are configured.',
    '7. Imports create farmer profiles only. They never import balances, milk transactions, settlements or payments.',
    '8. Existing banking details are only changed when an administrator explicitly approves those fields in the preview.',
    '9. Save the file as .xlsx or .csv, then upload it in the Import Center.',
    '',
    'Maximum file size: 6 MB. Maximum rows: 5,000.',
  ];
  lines.forEach((line, index) => {
    const row = instructions.addRow([line]);
    row.getCell(1).alignment = { wrapText: true, vertical: 'top' };
    if (index === 0) row.getCell(1).font = { bold: true, size: 14 };
  });

  const sheet = workbook.addWorksheet('Farmers', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });
  sheet.columns = HEADERS.map((column) => ({
    header: column.header + (column.required ? ' *' : ''),
    key: column.key,
    width: column.width,
  }));

  const headerRow = sheet.getRow(1);
  headerRow.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0E7490' } };
    cell.alignment = { vertical: 'middle' };
  });
  headerRow.height = 22;

  ['phone', 'accountNumber', 'farmerCode'].forEach((key) => {
    sheet.getColumn(key).numFmt = '@';
  });
  sheet.autoFilter = { from: 'A1', to: 'I1' };

  return workbook;
};

const buildTemplateFilename = () => 'Dairy_Hub_Farmer_Import_Template.xlsx';

module.exports = { buildFarmerTemplate, buildTemplateFilename };
