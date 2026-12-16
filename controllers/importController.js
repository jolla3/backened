// controllers/importController.js
const ImportJob = require('../models/importJob');
const logger = require('../utils/logger');
const farmerHandler = require('../services/importers/farmerHandler');
const { buildFarmerTemplate, buildTemplateFilename } = require('../services/importers/template');
const { ImportFileError } = require('../services/importers/fileParser');

const MAX_FILE_BYTES = 6 * 1024 * 1024;

const sendError = (res, error) => {
  const status = error.statusCode || (error instanceof ImportFileError ? 400 : 500);
  if (status >= 500) {
    logger.error('Import request failed', { error: error.message });
  }
  res.status(status).json({ error: error.message });
};

const downloadFarmerTemplate = async (req, res) => {
  try {
    const workbook = buildFarmerTemplate();
    const buffer = await workbook.xlsx.writeBuffer();
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader('Content-Disposition', `attachment; filename="${buildTemplateFilename()}"`);
    res.send(Buffer.from(buffer));
  } catch (error) {
    sendError(res, error);
  }
};

const previewFarmers = async (req, res) => {
  try {
    const { fileName, fileBase64, mapping } = req.body || {};
    if (!fileName || typeof fileName !== 'string') {
      return res.status(400).json({ error: 'fileName is required' });
    }
    if (!fileBase64 || typeof fileBase64 !== 'string') {
      return res.status(400).json({ error: 'fileBase64 is required' });
    }
    const cleanBase64 = fileBase64.includes(',') ? fileBase64.split(',').pop() : fileBase64;
    const buffer = Buffer.from(cleanBase64, 'base64');
    if (!buffer.length) {
      return res.status(400).json({ error: 'The uploaded file is empty' });
    }
    if (buffer.length > MAX_FILE_BYTES) {
      return res.status(413).json({ error: 'File is larger than the 6 MB limit' });
    }

    const preview = await farmerHandler.previewFarmers({
      buffer,
      fileName,
      mapping,
      cooperativeId: req.user.cooperativeId,
    });
    res.status(201).json(preview);
  } catch (error) {
    sendError(res, error);
  }
};

const listImports = async (req, res) => {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 20));
    const filter = {
      cooperativeId: req.user.cooperativeId,
      ...(req.query.type ? { type: req.query.type } : {}),
    };
    const [jobs, total] = await Promise.all([
      ImportJob.find(filter)
        .select('-rows -headers -mapping -detectedMapping')
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      ImportJob.countDocuments(filter),
    ]);
    res.json({ imports: jobs, total, page, limit });
  } catch (error) {
    sendError(res, error);
  }
};

const getImport = async (req, res) => {
  try {
    const job = await ImportJob.findOne({
      _id: req.params.id,
      cooperativeId: req.user.cooperativeId,
    }).lean();
    if (!job) return res.status(404).json({ error: 'Import not found' });
    res.json(job);
  } catch (error) {
    sendError(res, error);
  }
};

const commitFarmers = async (req, res) => {
  try {
    const cooperativeId = req.user.cooperativeId;
    if (!cooperativeId) {
      return res.status(400).json({ error: 'Cooperative ID missing from token' });
    }
    const result = await farmerHandler.commitFarmers({
      jobId: req.params.id,
      cooperativeId,
      userId: req.user.id,
      selections: req.body?.selections,
      reqMeta: {
        ipAddress: req.ip,
        userAgent: req.get('user-agent'),
      },
    });
    const job = await ImportJob.findOne({
      _id: req.params.id,
      cooperativeId,
    })
      .select('-rows -headers -mapping -detectedMapping')
      .lean();
    res.json({ ...result, import: job });
  } catch (error) {
    sendError(res, error);
  }
};

const downloadErrors = async (req, res) => {
  try {
    const job = await ImportJob.findOne({
      _id: req.params.id,
      cooperativeId: req.user.cooperativeId,
    });
    if (!job) return res.status(404).json({ error: 'Import not found' });
    const csv = farmerHandler.buildErrorCsv(job);
    const safeName = String(job.fileName || 'import').replace(/[^\w.-]+/g, '_');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}-errors.csv"`);
    res.send(csv);
  } catch (error) {
    sendError(res, error);
  }
};

module.exports = {
  downloadFarmerTemplate,
  previewFarmers,
  listImports,
  getImport,
  commitFarmers,
  downloadErrors,
};
