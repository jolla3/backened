const { createFarmersListWorkbook } = require('../utils/excel/farmersListExcel');
const { createMonthlySummaryWorkbook } = require('../utils/excel/monthlySummaryExcel');

describe('Excel exports omit metadata worksheets', () => {
  it('keeps the farmers export to the Farmers worksheet', async () => {
    const workbook = await createFarmersListWorkbook([
      {
        farmerCode: 'F-001',
        name: 'Test Farmer',
        phone: '254700000001',
        currentBalance: 125.5,
        active: true,
      },
    ]);

    expect(workbook.worksheets.map((worksheet) => worksheet.name)).toEqual([
      'Farmers',
    ]);
    expect(workbook.getWorksheet('Farmers').getRow(2).getCell('name').value).toBe(
      'Test Farmer'
    );
  });

  it('keeps the monthly summary export to the Monthly Summary worksheet', async () => {
    const workbook = await createMonthlySummaryWorkbook({
      rows: [
        {
          farmerCode: 'F-001',
          farmerName: 'Test Farmer',
          milkLitres: 10,
          grossEarnings: 500,
          deductions: 25,
          bonuses: 0,
          adjustments: 0,
          netPayout: 475,
        },
      ],
      totals: {
        milkLitres: 10,
        grossEarnings: 500,
        deductions: 25,
        bonuses: 0,
        adjustments: 0,
        netPayout: 475,
      },
    });

    expect(workbook.worksheets.map((worksheet) => worksheet.name)).toEqual([
      'Monthly Summary',
    ]);
    expect(
      workbook.getWorksheet('Monthly Summary').getRow(2).getCell('farmerName').value
    ).toBe('Test Farmer');
  });
});
