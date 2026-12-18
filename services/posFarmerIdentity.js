const Farmer = require('../models/farmer');

const identityError = (message, statusCode, code) => {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  return error;
};

const resolvePosFarmer = async ({ farmerId = null, farmerCode = null, cooperativeId }) => {
  if (!cooperativeId) throw identityError('Cooperative not identified', 403, 'COOPERATIVE_REQUIRED');
  const normalizedCode = typeof farmerCode === 'string' ? farmerCode.trim() : '';

  // A selected farmer's immutable database ID always wins over a non-unique code.
  if (farmerId) {
    if (!/^[a-f0-9]{24}$/i.test(String(farmerId))) {
      throw identityError('Invalid farmer ID', 400, 'INVALID_FARMER_ID');
    }
    const farmer = await Farmer.findOne({ _id: farmerId, cooperativeId })
      .select('_id name farmer_code phone cooperativeId').lean();
    if (!farmer) throw identityError('Farmer not found in this cooperative', 404, 'FARMER_NOT_FOUND');

    const canonicalCode = String(farmer.farmer_code || '').trim();
    if (normalizedCode && canonicalCode && normalizedCode !== canonicalCode) {
      throw identityError('Farmer ID and farmer code do not identify the same farmer', 409, 'FARMER_ID_CODE_MISMATCH');
    }
    return farmer;
  }

  // Legacy clients may send a code only. Never guess when that code is ambiguous.
  if (!normalizedCode) throw identityError('A farmer ID or farmer code is required', 400, 'FARMER_IDENTITY_REQUIRED');
  const matches = await Farmer.find({ farmer_code: normalizedCode, cooperativeId })
    .select('_id name farmer_code phone cooperativeId').limit(2).lean();
  if (!matches || matches.length === 0) {
    throw identityError('Farmer not found in this cooperative', 404, 'FARMER_NOT_FOUND');
  }
  if (matches.length > 1) {
    throw identityError('This farmer code is assigned to multiple farmers. Search and select the farmer again.', 409, 'AMBIGUOUS_FARMER_CODE');
  }
  return matches[0];
};

module.exports = { resolvePosFarmer };
