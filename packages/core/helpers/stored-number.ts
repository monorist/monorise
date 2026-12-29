// DynamoDB holds 38 significant digits, from 1E-130 to just under 1E+126.
const DIGITS = 38;
const SMALLEST = '1E-130';
const LARGEST = `${'9'.repeat(DIGITS)}E+${125 - DIGITS + 1}`;

const MANTISSA = BigInt(2) ** BigInt(52);
const big = (n: number) => BigInt(n);

/** `units * 2 ** power` in decimal, cut to 38 digits, up or down. */
const decimal = (units: bigint, power: number, round: 'up' | 'down') => {
  let digits =
    units * (power < 0 ? big(5) ** big(-power) : big(2) ** big(power));
  let exponent = Math.min(power, 0);
  const extra = digits.toString().length - DIGITS;
  if (extra > 0) {
    const unit = big(10) ** big(extra);
    const isCut = digits % unit !== big(0);
    digits = digits / unit + big(round === 'up' && isCut ? 1 : 0);
    exponent += extra;
  }
  return `${digits}E${exponent}`;
};

/** The size of a number in text: the power of ten of its first digit. */
const sizeOf = (text: string) => {
  const [digits, exponent] = text.split('E');
  return digits.length - 1 + Number(exponent);
};

export type Bound = { N: string; inclusive: boolean };

/**
 * Which stored numbers read back as `value`: those from `low` to `high`.
 *
 * DynamoDB adds in decimals, so an adjusted field can hold more digits than
 * the number it's read as, a whole one included, and wouldn't equal it.
 * Undefined for 0, which only 0 reads back as.
 */
export const storedRange = (
  value: number,
): { low: Bound; high: Bound } | undefined => {
  if (value === 0 || !Number.isFinite(value)) return undefined;

  // |value| is mantissa * 2 ** power.
  const bits = new BigUint64Array(
    new Float64Array([Math.abs(value)]).buffer,
  )[0];
  const mantissa = (bits % MANTISSA) + MANTISSA;
  const power = Number(bits / MANTISSA) - 1075;

  // Halfway to the numbers beside it. The one below a power of 2 is half as
  // far. No number DynamoDB holds is small enough to be stored otherwise.
  const upper = decimal(mantissa * big(2) + big(1), power - 1, 'down');
  const lower =
    mantissa === MANTISSA
      ? decimal(mantissa * big(4) - big(1), power - 2, 'up')
      : decimal(mantissa * big(2) - big(1), power - 1, 'up');

  // A bound DynamoDB can't hold is refused, even in a comparison.
  const near = sizeOf(lower) < -130 ? SMALLEST : lower;
  const far = sizeOf(upper) > 125 ? LARGEST : upper;

  const bound = (text: string): Bound => ({
    N: value < 0 ? `-${text}` : text,
    // Exactly halfway reads as the even one of the two.
    inclusive: Number(text) === Math.abs(value),
  });
  return value < 0
    ? { low: bound(far), high: bound(near) }
    : { low: bound(near), high: bound(far) };
};
