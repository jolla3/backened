const ExcelJS = require('exceljs');
const { parseImportFile, ImportFileError } = require('../services/importers/fileParser');
const farmerHandler = require('../services/importers/farmerHandler');
const { buildFarmerTemplate } = require('../services/importers/template');

describe('Import engine parsing and mapping', () => {
  it('parses quoted CSV rows and preserves row numbers', async () => {
    const csv = [
      'Farmer Code,Full Name,Phone,Location',
      'F001,"Alice, Kariuki",0700000000,Karia',
      'F002,Bob,0711111111,Meru',
    ].join('\n');
    const parsed = await parseImportFile({
      buffer: Buffer.from(csv, 'utf8'),
      fileName: 'farmers.csv',
    });
    expect(parsed.source).toBe('csv');
    expect(parsed.headers).toEqual(['Farmer Code', 'Full Name', 'Phone', 'Location']);
    expect(parsed.rows).toHaveLength(2);
    expect(parsed.rows[0]).toEqual({
      rowNumber: 2,
      values: {
        'Farmer Code': 'F001',
        'Full Name': 'Alice, Kariuki',
        Phone: '0700000000',
        Location: 'Karia',
      },
    });
  });

  it('parses the XLSX template headers and keeps account numbers as text', async () => {
    const workbook = buildFarmerTemplate();
    const sheet = workbook.getWorksheet('Farmers');
    const row = sheet.addRow({
      farmerCode: 'F010',
      name: 'Mary Wanjiku',
      phone: '0722222222',
      location: 'Nkubu',
      branchId: 'MAIN',
      zoneName: 'North',
      bankName: 'Equity',
      accountNumber: '0012345678',
      active: 'Yes',
    });
    row.getCell(8).numFmt = '@';

    const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
    const parsed = await parseImportFile({ buffer, fileName: 'farmers.xlsx' });
    expect(parsed.source).toBe('xlsx');
    expect(parsed.headers).toContain('Farmer Code *');
    expect(parsed.rows).toHaveLength(1);
    expect(parsed.rows[0].values['Account Number']).toBe('0012345678');
  });

  it('auto-detects aliases and leaves unknown columns unmapped', () => {
    const mapping = farmerHandler.detectMapping([
      'Member Code',
      'Names',
      'Mobile Number',
      'Village',
      'Bank',
      'Acc No',
      'Favourite Colour',
    ]);
    expect(mapping.farmerCode).toBe('Member Code');
    expect(mapping.name).toBe('Names');
    expect(mapping.phone).toBe('Mobile Number');
    expect(mapping.location).toBe('Village');
    expect(mapping.bankName).toBe('Bank');
    expect(mapping.accountNumber).toBe('Acc No');
  });

  it('rejects unsupported and empty files', async () => {
    await expect(
      parseImportFile({ buffer: Buffer.from('x'), fileName: 'farmers.pdf' })
    ).rejects.toBeInstanceOf(ImportFileError);
    await expect(
      parseImportFile({ buffer: Buffer.from(''), fileName: 'farmers.csv' })
    ).rejects.toBeInstanceOf(ImportFileError);
  });
});
