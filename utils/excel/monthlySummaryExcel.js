const ExcelJS = require('exceljs');

const moneyFmt = '#,##0.00';
const litresFmt = '#,##0.00';

const headerFill = {
  type: 'pattern',
  pattern: 'solid',
  fgColor: { argb: 'FF1F4E79' },
};
const headerFont = { bold: true, color: { argb: 'FFFFFFFF' }, size: 11 };
const totalFill = {
  type: 'pattern',
  pattern: 'solid',
  fgColor: { argb: 'FFD9E2F3' },
};

const LEGACY_MONEY_KEYS = ['grossEarnings', 'deductions', 'bonuses', 'adjustments', 'netPayout'];
const V2_MONEY_KEYS = [
  'milkEarnings',
  'openingDebtCarry',
  'feedRecovery',
  'otherDeductions',
  'settlementEntitlement',
  'settlementAmount',
  'confirmedPaid',
  'pendingReserved',
  'writtenOffNet',
  'outstandingLiability',
  'debtCarry',
];

/**
 * Build the Monthly Summary workbook.
 * - basis === 'locked_settlement_v2': locked settlement snapshot with separate
 *   wallet transfer/liability/confirmed cash/pending/write-off columns.
 * - default: legacy-compatible columns for historical callers/tests.
 */
const createMonthlySummaryWorkbook = async (paymentResult) => {
  const { rows, totals, basis } = paymentResult;
  const wb = new ExcelJS.Workbook();
  wb.creator = 'MaziwaSmart';
  wb.created = new Date();

  const ws = wb.addWorksheet('Monthly Summary', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });

  if (basis === 'locked_settlement_v2') {
    ws.columns = [
      { header: 'Farmer Code', key: 'farmerCode', width: 14 },
      { header: 'Farmer Name', key: 'farmerName', width: 28 },
      { header: 'Milk Quantity', key: 'milkLitres', width: 14 },
      { header: 'Milk Earnings', key: 'milkEarnings', width: 15 },
      { header: 'Opening Debt Carry', key: 'openingDebtCarry', width: 16 },
      { header: 'Feed Recovery', key: 'feedRecovery', width: 15 },
      { header: 'Other Deductions', key: 'otherDeductions', width: 15 },
      { header: 'Settlement Entitlement', key: 'settlementEntitlement', width: 18 },
      { header: 'Locked Settlement Amount', key: 'settlementAmount', width: 18 },
      { header: 'Confirmed Cash Paid', key: 'confirmedPaid', width: 16 },
      { header: 'Pending Instruction', key: 'pendingReserved', width: 16 },
      { header: 'Written Off (Net)', key: 'writtenOffNet', width: 16 },
      { header: 'Outstanding Liability', key: 'outstandingLiability', width: 18 },
      { header: 'Debt Carry Forward', key: 'debtCarry', width: 16 },
      { header: 'Status', key: 'status', width: 14 },
    ];
  } else {
    ws.columns = [
      { header: 'Farmer Code', key: 'farmerCode', width: 14 },
      { header: 'Farmer Name', key: 'farmerName', width: 28 },
      { header: 'Milk Quantity', key: 'milkLitres', width: 14 },
      { header: 'Gross Earnings', key: 'grossEarnings', width: 15 },
      { header: 'Deductions', key: 'deductions', width: 13 },
      { header: 'Bonuses', key: 'bonuses', width: 12 },
      { header: 'Adjustments', key: 'adjustments', width: 13 },
      { header: 'Net Payout', key: 'netPayout', width: 14 },
    ];
  }

  const headerRow = ws.getRow(1);
  headerRow.eachCell((cell) => {
    cell.fill = headerFill;
    cell.font = headerFont;
    cell.alignment = { horizontal: 'center', vertical: 'middle' };
  });
  headerRow.height = 20;

  const moneyKeys = basis === 'locked_settlement_v2' ? V2_MONEY_KEYS : LEGACY_MONEY_KEYS;

  for (const r of rows) {
    const row = ws.addRow(r);
    row.getCell('milkLitres').numFmt = litresFmt;
    for (const key of moneyKeys) {
      if (row.getCell(key)) row.getCell(key).numFmt = moneyFmt;
    }
  }

  const totalRow = ws.addRow({
    ...totals,
    farmerCode: '',
    farmerName: 'TOTAL',
  });
  totalRow.font = { bold: true };
  totalRow.eachCell((cell) => {
    cell.fill = totalFill;
  });
  totalRow.getCell('milkLitres').numFmt = litresFmt;
  for (const key of moneyKeys) {
    if (totalRow.getCell(key)) totalRow.getCell(key).numFmt = moneyFmt;
  }

  return wb;
};

module.exports = { createMonthlySummaryWorkbook };
