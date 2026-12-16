// services/importers/farmerHandler.js
//
// Domain handler for farmer register imports. It reuses the canonical farmer
// service for creation and never writes balances, ledger rows or financial
// records.

const Farmer = require('../../models/farmer');
const Zone = require('../../models/zone');
const ImportJob = require('../../models/importJob');
const AuditLog = require('../../models/auditLog');
const farmerService = require('../farmerService');
const { parseImportFile, ImportFileError, MAX_ROWS } = require('./fileParser');

const FIELD_DEFINITIONS = [
  {
    key: 'farmerCode',
    label: 'Farmer Code',
    required: true,
    aliases: ['farmer code', 'farmercode', 'code', 'member code', 'farmer no', 'farmer number', 'membership number', 'no'],
  },
  {
    key: 'name',
    label: 'Full Name',
    required: true,
    aliases: ['name', 'full name', 'farmer name', 'member name', 'names'],
  },
  {
    key: 'phone',
    label: 'Phone',
    required: true,
    aliases: ['phone', 'phone number', 'mobile', 'mobile number', 'telephone', 'contact', 'contact number'],
  },
  {
    key: 'location',
    label: 'Location',
    aliases: ['location', 'village', 'address', 'sub location', 'sublocation'],
  },
  { key: 'branchId', label: 'Branch', aliases: ['branch', 'branch id', 'branch code', 'collection branch'] },
  { key: 'zoneName', label: 'Zone', aliases: ['zone', 'zone name', 'milk zone'] },
  { key: 'bankName', label: 'Bank Name', aliases: ['bank', 'bank name', 'banking institution'] },
  {
    key: 'accountNumber',
    label: 'Account Number',
    aliases: ['account number', 'account no', 'acc no', 'bank account', 'bank account number', 'account'],
  },
  { key: 'active', label: 'Active', aliases: ['active', 'status', 'is active', 'member status'] },
];

const EDITABLE_BANK_FIELDS = ['bankName', 'accountNumber'];

const normalizeKey = (value) =>
  String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');

const normalizeCode = (value) => String(value || '').replace(/\s+/g, ' ').trim().toUpperCase();

const normalizePhone = (value) => {
  const raw = String(value || '').trim();
  const plus = raw.startsWith('+') ? '+' : '';
  return plus + raw.replace(/[^\d]/g, '');
};

const phoneKey = (value) => normalizePhone(value).replace(/\D/g, '').slice(-9);

const normalizeText = (value) => String(value == null ? '' : value).replace(/\s+/g, ' ').trim();

const parseActive = (value) => {
  const text = normalizeKey(value);
  if (!text || ['yes', 'y', 'true', '1', 'active', 'enabled'].includes(text)) return true;
  if (['no', 'n', 'false', '0', 'inactive', 'disabled', 'suspended'].includes(text)) return false;
  return null;
};

const detectMapping = (headers) => {
  const mapping = {};
  const used = new Set();
  for (const field of FIELD_DEFINITIONS) {
    const aliases = field.aliases.map(normalizeKey);
    const match = headers.find(
      (header) => !used.has(header) && aliases.includes(normalizeKey(header))
    );
    if (match) {
      mapping[field.key] = match;
      used.add(match);
    }
  }
  return mapping;
};

const sanitizeMapping = (mapping, headers) => {
  const safe = {};
  const validFields = new Set(FIELD_DEFINITIONS.map((field) => field.key));
  for (const [key, value] of Object.entries(mapping || {})) {
    if (validFields.has(key) && headers.includes(value)) safe[key] = value;
  }
  return safe;
};

const mapValues = (source, mapping) => {
  const result = {};
  for (const field of FIELD_DEFINITIONS) {
    const header = mapping[field.key];
    result[field.key] = header ? normalizeText(source[header]) : '';
  }
  return result;
};

const buildExistingSnapshot = (farmer) => ({
  id: farmer._id,
  farmerCode: farmer.farmer_code || '',
  name: farmer.name || '',
  phone: farmer.phone || '',
  location: farmer.location || '',
  branchId: farmer.branch_id || '',
  zoneName: farmer.zoneName || '',
  bankName: farmer.bankName || '',
  accountNumber: farmer.accountNumber || '',
  active: farmer.isActive !== false,
});

const buildConflicts = (incoming, existing) => {
  const comparisons = [
    ['name', 'Name', incoming.name, existing.name],
    ['phone', 'Phone', incoming.phone, existing.phone],
    ['location', 'Location', incoming.location, existing.location],
    ['bankName', 'Bank Name', incoming.bankName, existing.bankName],
    ['accountNumber', 'Account Number', incoming.accountNumber, existing.accountNumber],
  ];
  return comparisons
    .filter(([field, , incomingValue, existingValue]) => {
      if (!incomingValue) return false;
      if (field === 'phone') return phoneKey(incomingValue) !== phoneKey(existingValue);
      return normalizeText(incomingValue).toLowerCase() !== normalizeText(existingValue).toLowerCase();
    })
    .map(([field, label, incomingValue, existingValue]) => ({
      field,
      label,
      existing: existingValue || '',
      incoming: incomingValue || '',
    }));
};

const previewFarmers = async ({ buffer, fileName, mapping, cooperativeId }) => {
  const parsed = await parseImportFile({ buffer, fileName });
  const detectedMapping = detectMapping(parsed.headers);
  const selectedMapping = Object.keys(mapping || {}).length
    ? sanitizeMapping(mapping, parsed.headers)
    : detectedMapping;
  const usedHeaders = new Set(Object.values(selectedMapping));
  const unknownColumns = parsed.headers.filter((header) => !usedHeaders.has(header));

  const [existingFarmers, zones] = await Promise.all([
    Farmer.find({ cooperativeId })
      .select('farmer_code name phone location branch_id zoneName bankName accountNumber isActive')
      .lean(),
    Zone.find({ cooperativeId }).select('name').lean(),
  ]);

  const existingByCode = new Map();
  const existingByPhone = new Map();
  for (const farmer of existingFarmers) {
    existingByCode.set(normalizeCode(farmer.farmer_code), farmer);
    const key = phoneKey(farmer.phone);
    if (key) existingByPhone.set(key, farmer);
  }
  const zoneNames = new Set(zones.map((zone) => normalizeKey(zone.name)).filter(Boolean));

  const seenCodes = new Map();
  const rows = parsed.rows.slice(0, MAX_ROWS).map((sourceRow) => {
    const values = mapValues(sourceRow.values, selectedMapping);
    const errors = [];
    const warnings = [];
    const farmerCode = normalizeCode(values.farmerCode);
    const phone = normalizePhone(values.phone);
    const active = parseActive(values.active);

    if (!farmerCode) errors.push({ field: 'farmerCode', code: 'required', message: 'Farmer code is required' });
    if (!values.name) errors.push({ field: 'name', code: 'required', message: 'Full name is required' });
    if (!phone) errors.push({ field: 'phone', code: 'required', message: 'Phone number is required' });
    else if (!/^\+?\d{9,15}$/.test(phone)) {
      errors.push({ field: 'phone', code: 'invalid_phone', message: 'Phone number must contain 9 to 15 digits' });
    }
    if (active === null) {
      warnings.push({ field: 'active', code: 'unknown_active', message: 'Unrecognised active value; the farmer will be active' });
    }
    if (values.bankName && !values.accountNumber) {
      errors.push({ field: 'accountNumber', code: 'bank_incomplete', message: 'Account number is required when a bank name is supplied' });
    }
    if (values.accountNumber && !values.bankName) {
      errors.push({ field: 'bankName', code: 'bank_incomplete', message: 'Bank name is required when an account number is supplied' });
    }
    if (values.zoneName && zoneNames.size > 0 && !zoneNames.has(normalizeKey(values.zoneName))) {
      errors.push({ field: 'zoneName', code: 'invalid_zone', message: `Zone "${values.zoneName}" does not exist in this cooperative` });
    }

    let status = 'new';
    let existing = null;

    if (farmerCode && seenCodes.has(farmerCode)) {
      errors.push({
        field: 'farmerCode',
        code: 'duplicate_in_file',
        message: `Farmer code ${farmerCode} appears more than once in this file (first on row ${seenCodes.get(farmerCode)})`,
      });
      status = 'duplicate';
    } else if (farmerCode) {
      seenCodes.set(farmerCode, sourceRow.rowNumber);
      const match = existingByCode.get(farmerCode);
      if (match) {
        existing = buildExistingSnapshot(match);
        status = 'existing';
        const conflicts = buildConflicts(values, existing);
        if (conflicts.length) {
          warnings.push({
            field: 'record',
            code: 'existing_conflicts',
            message: 'This farmer already exists and the incoming details differ',
          });
        }
      }
    }

    if (status === 'new' && phone) {
      const phoneMatch = existingByPhone.get(phoneKey(phone));
      if (phoneMatch) {
        status = 'review';
        warnings.push({
          field: 'phone',
          code: 'potential_duplicate_phone',
          message: `Phone number matches existing farmer ${phoneMatch.farmer_code || phoneMatch.name}. Confirm this is a different farmer.`,
        });
      }
    }

    if (errors.length) status = 'invalid';

    const conflicts = existing ? buildConflicts(values, existing) : [];

    return {
      rowNumber: sourceRow.rowNumber,
      status,
      action: status === 'new' ? 'create' : 'skip',
      farmerCode,
      name: values.name,
      phone,
      location: values.location,
      branchId: values.branchId,
      zoneName: values.zoneName,
      bankName: values.bankName,
      accountNumber: values.accountNumber,
      active: active === null ? true : active,
      errors,
      warnings,
      conflicts,
      existingFarmerId: existing?.id || null,
      existing: existing || null,
      bankUpdateCandidate: Boolean(existing && conflicts.some((conflict) => EDITABLE_BANK_FIELDS.includes(conflict.field))),
    };
  });

  const summary = buildSummary(rows);
  const job = await ImportJob.create({
    cooperativeId,
    type: 'farmers',
    status: 'previewed',
    fileName,
    fileSize: buffer.length,
    source: parsed.source,
    mapping: selectedMapping,
    detectedMapping,
    headers: parsed.headers,
    unknownColumns,
    rows: rows.map(({ errors, warnings, ...rest }) => ({
      ...rest,
      rowErrors: errors,
      rowWarnings: warnings,
    })),
    summary,
  });

  return {
    importId: job._id,
    fileName,
    source: parsed.source,
    headers: parsed.headers,
    detectedMapping,
    mapping: selectedMapping,
    unknownColumns,
    fieldDefinitions: FIELD_DEFINITIONS.map(({ key, label, required }) => ({ key, label, required })),
    rows,
    summary,
  };
};

const buildSummary = (rows) => ({
  totalRows: rows.length,
  newCount: rows.filter((row) => row.status === 'new').length,
  existingCount: rows.filter((row) => row.status === 'existing').length,
  duplicateCount: rows.filter((row) => row.status === 'duplicate').length,
  invalidCount: rows.filter((row) => row.status === 'invalid').length,
  reviewCount: rows.filter((row) => row.status === 'review').length,
  bankUpdateCandidates: rows.filter((row) => row.bankUpdateCandidate).length,
});

const commitFarmers = async ({
  jobId,
  cooperativeId,
  userId,
  selections,
  reqMeta = {},
}) => {
  const job = await ImportJob.findOne({ _id: jobId, cooperativeId, type: 'farmers' });
  if (!job) throw new ImportFileError('Import job not found', 404);
  if (job.status === 'committed' && job.result) return job.result;

  const selectionMap = new Map(
    (Array.isArray(selections) ? selections : []).map((selection) => [Number(selection.rowNumber), selection])
  );

  const result = {
    imported: 0,
    skippedExisting: 0,
    bankUpdated: 0,
    skippedInvalid: 0,
    failed: 0,
    rows: [],
  };

  for (const row of job.rows) {
    const selection = selectionMap.get(row.rowNumber);
    const action = selection?.action || row.action || 'skip';
    const approvedFields = Array.isArray(selection?.approvedFields)
      ? selection.approvedFields.filter((field) => EDITABLE_BANK_FIELDS.includes(field))
      : [];

    if (row.status === 'invalid' || row.status === 'duplicate') {
      result.skippedInvalid += 1;
      result.rows.push({ rowNumber: row.rowNumber, farmerCode: row.farmerCode, result: 'skipped_invalid' });
      continue;
    }

    if (row.status === 'existing') {
      if (action === 'update_bank' && approvedFields.length && row.existingFarmerId) {
        const updates = {};
        for (const field of approvedFields) {
          const incoming = field === 'bankName' ? row.bankName : row.accountNumber;
          if (incoming) updates[field] = incoming;
        }
        if (Object.keys(updates).length) {
          try {
            await farmerService.updateFarmer(row.existingFarmerId, updates, cooperativeId);
            result.bankUpdated += 1;
            result.rows.push({
              rowNumber: row.rowNumber,
              farmerCode: row.farmerCode,
              result: 'updated_bank',
              fields: Object.keys(updates),
            });
            continue;
          } catch (error) {
            result.failed += 1;
            result.rows.push({
              rowNumber: row.rowNumber,
              farmerCode: row.farmerCode,
              result: 'failed',
              message: error.message,
            });
            continue;
          }
        }
      }
      result.skippedExisting += 1;
      result.rows.push({ rowNumber: row.rowNumber, farmerCode: row.farmerCode, result: 'skipped_existing' });
      continue;
    }

    if (action !== 'create') {
      result.skippedInvalid += 1;
      result.rows.push({ rowNumber: row.rowNumber, farmerCode: row.farmerCode, result: 'skipped_invalid' });
      continue;
    }

    // Re-check at commit time: another request may have created this code.
    const existing = await Farmer.findOne({
      cooperativeId,
      farmer_code: row.farmerCode,
    }).select('_id');

    if (existing) {
      result.skippedExisting += 1;
      result.rows.push({ rowNumber: row.rowNumber, farmerCode: row.farmerCode, result: 'skipped_existing' });
      continue;
    }

    try {
      await farmerService.createFarmer(
        {
          farmer_code: row.farmerCode,
          name: row.name,
          phone: row.phone,
          location: row.location || '',
          branch_id: row.branchId || '',
          zoneName: row.zoneName || '',
          bankName: row.bankName || '',
          accountNumber: row.accountNumber || '',
          isActive: row.active !== false,
        },
        cooperativeId
      );
      result.imported += 1;
      result.rows.push({ rowNumber: row.rowNumber, farmerCode: row.farmerCode, result: 'created' });
    } catch (error) {
      const duplicate = error.statusCode === 409 || error.code === 11000;
      if (duplicate) {
        result.skippedExisting += 1;
        result.rows.push({ rowNumber: row.rowNumber, farmerCode: row.farmerCode, result: 'skipped_existing' });
      } else {
        result.failed += 1;
        result.rows.push({
          rowNumber: row.rowNumber,
          farmerCode: row.farmerCode,
          result: 'failed',
          message: error.message,
        });
      }
    }
  }

  job.status = 'committed';
  job.committedBy = userId;
  job.committedAt = new Date();
  job.result = result;
  await job.save();

  await AuditLog.create({
    userId,
    action: 'FARMER_IMPORT_COMPLETED',
    metadata: {
      importId: job._id.toString(),
      cooperativeId: String(cooperativeId),
      fileName: job.fileName,
      summary: job.summary,
      result: {
        imported: result.imported,
        skippedExisting: result.skippedExisting,
        bankUpdated: result.bankUpdated,
        skippedInvalid: result.skippedInvalid,
        failed: result.failed,
      },
    },
    ipAddress: reqMeta.ipAddress,
    userAgent: reqMeta.userAgent,
  }).catch(() => {});

  return result;
};

const buildErrorCsv = (job) => {
  const escape = (value) => `"${String(value == null ? '' : value).replace(/"/g, '""')}"`;
  const lines = ['Row,Farmer Code,Name,Status,Result,Errors,Warnings'];
  for (const row of job.rows) {
    const rowResult = job.result?.rows?.find((entry) => entry.rowNumber === row.rowNumber);
    lines.push(
      [
        row.rowNumber,
        row.farmerCode,
        row.name,
        row.status,
        rowResult?.result || row.action || '',
        (row.rowErrors || row.errors || []).map((error) => error.message).join('; '),
        (row.rowWarnings || row.warnings || []).map((warning) => warning.message).join('; '),
      ]
        .map(escape)
        .join(',')
    );
  }
  return lines.join('\n');
};

module.exports = {
  FIELD_DEFINITIONS,
  EDITABLE_BANK_FIELDS,
  detectMapping,
  previewFarmers,
  commitFarmers,
  buildErrorCsv,
  buildSummary,
};
