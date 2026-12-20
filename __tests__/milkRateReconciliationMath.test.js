const {
  roundPayout,
  calculateRemainingCredit,
} = require('../utils/milkRateReconciliationMath');

describe('milk rate reconciliation math', () => {
  test('calculates the rate difference from the stored original payout', () => {
    const result = calculateRemainingCredit({
      litres: 4.5,
      sourceRate: 52,
      targetRate: 55,
      originalPayout: 234,
    });

    expect(result.targetPayout).toBe(247.5);
    expect(result.amountToCredit).toBe(13.5);
    expect(result.eligible).toBe(true);
  });

  test('preserves fractional-litre money to two decimal places', () => {
    const result = calculateRemainingCredit({
      litres: 0.5,
      sourceRate: 52,
      targetRate: 55,
      originalPayout: 26,
    });

    expect(result.targetPayout).toBe(27.5);
    expect(result.amountToCredit).toBe(1.5);
    expect(roundPayout(0.5 * 3)).toBe(1.5);
  });

  test('subtracts credits already posted by an earlier reconciliation', () => {
    const result = calculateRemainingCredit({
      litres: 4.5,
      sourceRate: 52,
      targetRate: 57,
      originalPayout: 234,
      previouslyCredited: 13.5,
    });

    expect(result.targetPayout).toBe(256.5);
    expect(result.amountToCredit).toBe(9);
  });

  test('does not credit a transaction that has already reached the target payout', () => {
    const result = calculateRemainingCredit({
      litres: 4.5,
      sourceRate: 52,
      targetRate: 55,
      originalPayout: 234,
      previouslyCredited: 13.5,
    });

    expect(result.amountToCredit).toBe(0);
    expect(result.eligible).toBe(false);
  });

  test('does not create a negative adjustment when the target rate is lower', () => {
    const result = calculateRemainingCredit({
      litres: 10,
      sourceRate: 55,
      targetRate: 52,
      originalPayout: 550,
    });

    expect(result.targetPayout).toBe(520);
    expect(result.amountToCredit).toBe(0);
    expect(result.eligible).toBe(false);
  });
});
