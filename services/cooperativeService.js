const Cooperative = require('../models/cooperative');
const AuditLog = require('../models/auditLog');
const logger = require('../utils/logger');

const flatten = (coop) => {
  const c = coop && coop.toObject ? coop.toObject() : (coop || {});
  const closingDayHistory = Array.isArray(c.feedClosingDayHistory)
    ? c.feedClosingDayHistory
      .filter((entry) => entry && Number.isInteger(Number(entry.closingDay)))
      .map((entry) => ({
        closingDay: Number(entry.closingDay),
        effectiveFrom: entry.effectiveFrom || null,
        changedAt: entry.changedAt || null,
        note: entry.note || '',
      }))
      .sort((a, b) => String(a.effectiveFrom || '').localeCompare(String(b.effectiveFrom || '')))
    : [];
  return {
    id: c._id,
    name: c.name,
    registrationNumber: c.registrationNumber,
    // The UI reads flat county/town/phone/email fields. Keep the nested
    // location/contact objects for backwards compatibility.
    county: c.county || c.location?.county || '',
    town: c.location?.address || '',
    phone: c.contact?.phone || '',
    email: c.contact?.email || '',
    manager: c.contact?.manager || '',
    website: c.website || '',
    senderName: c.senderName || '',
    allowNegativeBalances: c.allowNegativeBalances === true,
    feedClosingDay: Number.isInteger(c.feedClosingDay) ? c.feedClosingDay : 22,
    feedClosingDayHistory: closingDayHistory,
    feedClosingDayPolicyNote:
      'Changes apply only to new sales accepted from the effective date. Existing sales retain their frozen feed period; offline sales validate the policy effective at their original business date.',
    smsEnabled: c.smsEnabled === true,
    isActive: c.isActive !== false,
    location: c.location || {},
    contact: c.contact || {},
    adminId: c.adminId || null,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
  };
};

/**
 * Map flat frontend fields to nested schema fields. Empty strings are allowed
 * so a value can be cleared once set.
 */
const mapCooperativeUpdate = (data) => {
  const update = {};
  const source = data || {};

  if (source.name !== undefined) update.name = source.name;
  if (source.registrationNumber !== undefined) update.registrationNumber = source.registrationNumber;
  if (source.county !== undefined) {
    update.county = source.county;
    update['location.county'] = source.county;
  }
  if (source.town !== undefined) update['location.address'] = source.town;
  if (source.phone !== undefined) update['contact.phone'] = source.phone;
  if (source.email !== undefined) update['contact.email'] = source.email;
  if (source.manager !== undefined) update['contact.manager'] = source.manager;
  if (source.website !== undefined) update.website = source.website;
  if (source.senderName !== undefined) update.senderName = source.senderName;
  if (source.allowNegativeBalances !== undefined) {
    update.allowNegativeBalances = source.allowNegativeBalances === true;
  }
  if (source.smsEnabled !== undefined) {
    update.smsEnabled = source.smsEnabled === true;
  }
  if (source.feedClosingDay !== undefined) {
    const closingDay = Number(source.feedClosingDay);
    if (!Number.isInteger(closingDay) || closingDay < 1 || closingDay > 28) {
      throw new Error('feedClosingDay must be an integer between 1 and 28');
    }
    update.feedClosingDay = closingDay;
  }
  return update;
};

/**
 * Get cooperative profile.
 */
const getProfile = async (cooperativeId) => {
  const coop = await Cooperative.findById(cooperativeId);
  if (!coop) throw new Error('Cooperative not found');
  return flatten(coop);
};

/**
 * Update cooperative profile with proper field mapping.
 */
const updateProfile = async (cooperativeId, data, actor = null) => {
  const updates = mapCooperativeUpdate(data);
  if (Object.keys(updates).length === 0) {
    throw new Error('No valid fields to update');
  }

  const before = await Cooperative.findById(cooperativeId).lean();
  if (!before) throw new Error('Cooperative not found');

  const updateDoc = { $set: updates };
  if (
    updates.feedClosingDay !== undefined &&
    Number(before.feedClosingDay ?? 22) !== Number(updates.feedClosingDay)
  ) {
    const { getKenyaDateString, isValidDateString } = require('../utils/dateUtils');
    const requestedEffectiveFrom = data?.feedClosingEffectiveFrom;
    if (
      requestedEffectiveFrom !== undefined &&
      requestedEffectiveFrom !== null &&
      requestedEffectiveFrom !== '' &&
      !isValidDateString(requestedEffectiveFrom)
    ) {
      const error = new Error('feedClosingEffectiveFrom must be a YYYY-MM-DD date');
      error.statusCode = 400;
      throw error;
    }
    const effectiveFrom =
      requestedEffectiveFrom && isValidDateString(requestedEffectiveFrom)
        ? requestedEffectiveFrom
        : getKenyaDateString(new Date());
    const previousClosingDay = Number.isInteger(Number(before.feedClosingDay))
      ? Number(before.feedClosingDay)
      : 22;
    const beforeHistory = Array.isArray(before.feedClosingDayHistory)
      ? before.feedClosingDayHistory
      : [];
    const historyEntry = {
      closingDay: updates.feedClosingDay,
      effectiveFrom,
      ...(actor?.id ? { changedBy: actor.id } : {}),
      changedAt: new Date(),
      note: String(data?.feedClosingNote || 'Closing day updated').trim().slice(0, 500),
    };
    const historyEntries = [];
    if (beforeHistory.length === 0) {
      // Record the previously effective policy so offline sales captured
      // before the first recorded change still resolve to the old closing day.
      historyEntries.push({
        closingDay: previousClosingDay,
        effectiveFrom: '1970-01-01',
        changedAt: new Date(),
        note: 'Baseline policy before effective-dated closing-day change',
      });
    }
    historyEntries.push(historyEntry);
    updateDoc.$push = { feedClosingDayHistory: { $each: historyEntries } };
  }

  const coop = await Cooperative.findByIdAndUpdate(
    cooperativeId,
    updateDoc,
    { new: true, runValidators: true }
  );
  if (!coop) throw new Error('Cooperative not found');

  try {
    await AuditLog.create({
      userId: actor?.id || null,
      action: 'COOPERATIVE_SETTINGS_UPDATED',
      metadata: {
        actorId: actor?.id || null,
        cooperativeId,
        correlationId: actor?.correlationId || null,
        before: {
          name: before.name,
          registrationNumber: before.registrationNumber,
          county: before.county,
          location: before.location,
          contact: before.contact,
          website: before.website,
          senderName: before.senderName,
          allowNegativeBalances: before.allowNegativeBalances,
          feedClosingDay: before.feedClosingDay,
          smsEnabled: before.smsEnabled,
        },
        after: updates,
      },
      timestamp: new Date(),
    });
  } catch (error) {
    logger.warn('Cooperative settings audit failed', { error: error.message });
  }

  logger.info('Cooperative profile updated', { cooperativeId });
  return flatten(coop);
};

module.exports = {
  getProfile,
  updateProfile,
};
