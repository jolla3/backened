const roundPayout = (value) => {
  const number = Number(value);
  if (!Number.isFinite(number)) throw new Error('A monetary value must be finite');
  return Number(number.toFixed(2));
};

const calculateRemainingCredit = ({
  litres,
  sourceRate,
  targetRate,
  originalPayout,
  previouslyCredited = 0,
}) => {
  const quantity = Number(litres);
  const fromRate = Number(sourceRate);
  const toRate = Number(targetRate);
  const original = Number(originalPayout);
  const prior = Number(previouslyCredited);

  if (![quantity, fromRate, toRate, original, prior].every(Number.isFinite)) {
    throw new Error('Rate reconciliation inputs must be finite numbers');
  }
  if (quantity <= 0 || fromRate <= 0 || toRate <= 0 || original < 0 || prior < 0) {
    throw new Error('Rate reconciliation inputs are outside the valid range');
  }

  const targetPayout = roundPayout(quantity * toRate);
  const previousCredits = roundPayout(prior);
  const remainingCredit = toRate > fromRate
    ? roundPayout(Math.max(0, targetPayout - roundPayout(original) - previousCredits))
    : 0;

  return {
    targetPayout,
    previouslyCredited: previousCredits,
    amountToCredit: remainingCredit,
    eligible: toRate > fromRate && remainingCredit > 0,
  };
};

module.exports = { roundPayout, calculateRemainingCredit };
