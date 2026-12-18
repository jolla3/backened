const Joi = require('joi');

const milkTransactionSchema = Joi.object({
  farmer_id: Joi.string().hex().length(24).optional(),
  farmer_code: Joi.string().trim().optional(),
  litres: Joi.number().positive().required(),
  porter_id: Joi.string().optional().allow(null),
zone: Joi.string().optional().allow(null, ''),
  device_seq_num: Joi.number().integer().min(0).required(),
  timestamp_local: Joi.date().iso().optional(),
  cooperativeId: Joi.string().required()
}).or('farmer_id', 'farmer_code').unknown(true);   // ✅ allows idempotency_key etc.

const farmerCodeSchema = Joi.object({
  farmer_code: Joi.string().required()
});

module.exports = {
  milkTransactionSchema,
  farmerCodeSchema
};
