import java.math.BigDecimal;
import java.math.BigInteger;
import java.math.MathContext;
import java.math.RoundingMode;
import java.util.Random;

// BigInteger and BigDecimal arithmetic on seeded operands of many sizes, on
// both sides of the sizes where the algorithms change, with runs of zero and
// one bits for the carries. Each section prints one hash of its results.
public class BigNumbers {
  static final Random R = new Random(11);
  static long hash;

  static void add(Object o) { hash = hash * 31 + o.hashCode(); }

  // also that the result is in canonical form
  static void big(BigInteger x) {
    add(x);
    add(x.signum() + x.bitLength() * 3 + x.getLowestSetBit() * 7 + x.bitCount() * 11);
    if (!x.equals(new BigInteger(x.toByteArray()))) throw new AssertionError(x.toString(16));
  }

  static void attempt(Runnable r) {
    try {
      r.run();
    } catch (ArithmeticException | NumberFormatException e) {
      add(e.toString());
    }
  }

  static BigInteger random(int words) {
    if (words == 0) return BigInteger.ZERO;
    int bits = words * 32 - R.nextInt(32);
    BigInteger x = switch (R.nextInt(6)) {
      case 0 -> BigInteger.ONE.shiftLeft(bits - 1);
      case 1 -> BigInteger.ONE.shiftLeft(bits).subtract(BigInteger.ONE);
      case 2 -> BigInteger.ONE.shiftLeft(bits - 1).add(BigInteger.valueOf(R.nextInt(3)));
      case 3 -> {
        BigInteger y = BigInteger.ZERO;
        for (int i = 0; i < 4; i++) y = y.setBit(R.nextInt(bits));
        yield y.setBit(bits - 1);
      }
      default -> new BigInteger(bits, R).setBit(bits - 1);
    };
    return R.nextBoolean() ? x : x.negate();
  }

  static void section(String name) {
    System.out.println(name + " " + hash);
  }

  public static void main(String[] args) {
    int[] sizes = {0, 1, 2, 3, 4, 8, 19, 20, 21, 31, 32, 33, 39, 41, 79, 80, 81, 120, 127, 128, 129, 215, 216, 239, 240, 241, 500};

    for (int a : sizes) for (int b : sizes) {
      BigInteger x = random(a), y = random(b);
      big(x.add(y));
      big(x.subtract(y));
      big(x.multiply(y));
      big(y.subtract(x));
      big(x.add(x.negate()));
    }
    section("add subtract multiply");
    for (int a : sizes) for (int i = 0; i < 4; i++) {
      BigInteger x = random(a);
      big(x.multiply(x));
      big(x.pow(2));
      big(x.pow(5));
      big(x.multiply(BigInteger.valueOf(R.nextLong())));
      big(x.multiply(BigInteger.valueOf(R.nextInt())));
      big(x.multiply(BigInteger.valueOf(1L << R.nextInt(63))));
      BigDecimal d = new BigDecimal(x);
      for (long v : new long[] {Long.MIN_VALUE, Long.MAX_VALUE, -1, 0, 7, 1L << 32, R.nextLong()}) add(d.multiply(BigDecimal.valueOf(v)));
    }
    section("squares and small factors");

    int[] divisors = {0, 1, 2, 3, 8, 20, 21, 39, 79, 80, 81, 160, 300};
    for (int a : sizes) for (int b : divisors) {
      BigInteger x = random(a), y = random(b);
      attempt(() -> big(x.divide(y)));
      attempt(() -> big(x.remainder(y)));
      attempt(() -> big(x.mod(y.abs())));
      attempt(() -> {
        for (BigInteger q : x.divideAndRemainder(y)) big(q);
      });
      attempt(() -> big(x.multiply(y).divide(y)));
      attempt(() -> big(x.multiply(y).add(x.remainder(y)).remainder(y)));
    }
    section("divide");
    // divisors that are powers of two times something small, and quotients of
    // shapes that make the schoolbook estimate overshoot
    for (int i = 0; i < 400; i++) {
      BigInteger x = BigInteger.ONE.shiftLeft(R.nextInt(3000)).subtract(BigInteger.valueOf(R.nextInt(5)));
      BigInteger y = BigInteger.valueOf(1 + R.nextInt(100)).shiftLeft(R.nextInt(1500));
      if (i % 2 == 0) y = BigInteger.ONE.shiftLeft(32 + R.nextInt(1500)).add(BigInteger.valueOf(R.nextInt(3) - 1));
      for (BigInteger q : x.divideAndRemainder(y)) big(q);
      for (BigInteger q : y.divideAndRemainder(x.add(BigInteger.TWO))) big(q);
    }
    section("divide shapes");

    for (int a : sizes) for (int b : new int[] {0, 1, 2, 3, 8, 40, 100}) {
      BigInteger x = random(a), y = random(b), common = random(1 + R.nextInt(3));
      big(x.gcd(y));
      big(x.multiply(common).gcd(y.multiply(common)));
      attempt(() -> big(x.modInverse(y)));
      attempt(() -> big(x.modInverse(y.abs())));
      attempt(() -> big(x.modInverse(y.abs().setBit(0))));
      attempt(() -> big(x.modInverse(y.abs().clearBit(0))));
      attempt(() -> big(x.setBit(0).modInverse(y.abs().clearBit(0))));
      attempt(() -> big(x.setBit(0).modInverse(BigInteger.ONE.shiftLeft(1 + R.nextInt(200)))));
    }
    section("gcd and inverse");

    for (int a : sizes) for (int i = 0; i < 6; i++) {
      BigInteger x = random(a).abs().shiftRight(R.nextInt(32));
      big(x.sqrt());
      for (BigInteger s : x.sqrtAndRemainder()) big(s);
      BigInteger square = x.multiply(x);
      big(square.sqrt());
      attempt(() -> big(square.subtract(BigInteger.ONE).sqrt()));
      attempt(() -> big(square.add(x).add(x).sqrt()));
    }
    for (int bits = 1; bits < 200; bits++) {
      BigInteger p = BigInteger.ONE.shiftLeft(bits);
      for (int k = -2; k <= 2; k++) big(p.add(BigInteger.valueOf(k)).max(BigInteger.ZERO).sqrt());
    }
    attempt(() -> BigInteger.valueOf(-1).sqrt());
    section("sqrt");

    for (int a : new int[] {1, 2, 4, 16, 17, 32, 64}) for (int i = 0; i < 12; i++) {
      BigInteger x = random(a), m = random(1 + R.nextInt(a)).abs();
      BigInteger e = i < 4 ? BigInteger.valueOf(i) : i < 6 ? BigInteger.valueOf(65537) : random(1 + R.nextInt(i < 10 ? 2 : a)).abs();
      attempt(() -> big(x.modPow(e, m)));
      attempt(() -> big(x.modPow(e, m.setBit(0))));
      attempt(() -> big(x.modPow(e, m.clearBit(0))));
      attempt(() -> big(x.modPow(e.negate(), m.setBit(0))));
    }
    big(BigInteger.valueOf(7).modPow(BigInteger.TEN, BigInteger.ONE));
    big(BigInteger.valueOf(14).modPow(BigInteger.TEN, BigInteger.valueOf(7)));
    attempt(() -> BigInteger.TWO.modPow(BigInteger.ONE, BigInteger.ZERO));
    section("modPow");

    for (int n = -100; n < 2000; n++) add(BigInteger.valueOf(n).isProbablePrime(20));
    for (int bits : new int[] {31, 64, 100, 128, 256, 512, 600}) {
      BigInteger p = BigInteger.probablePrime(bits, R), q = BigInteger.probablePrime(bits, R);
      big(p);
      add(p.isProbablePrime(50) + " " + p.multiply(q).isProbablePrime(50) + " " + p.add(BigInteger.TWO).isProbablePrime(50));
      big(p.nextProbablePrime());
      big(new BigInteger(bits, R).nextProbablePrime());
    }
    // a Carmichael number and a strong pseudoprime to base 2
    add(BigInteger.valueOf(561).isProbablePrime(50) + " " + new BigInteger("3215031751").isProbablePrime(50));
    section("primes");

    for (int a : sizes) for (int radix : new int[] {10, 2, 16, 36, 3 + R.nextInt(33)}) {
      BigInteger x = random(a);
      String s = x.toString(radix);
      add(s);
      big(new BigInteger(s, radix));
      big(new BigInteger("000" + x.abs().toString(radix).toUpperCase(), radix));
      if (x.signum() >= 0) big(new BigInteger("+" + s, radix));
    }
    add(BigInteger.TEN.toString(1) + BigInteger.TEN.toString(37) + BigInteger.ZERO.toString(5));
    BigInteger huge = random(3200);
    add(huge.toString());
    big(new BigInteger(huge.toString()));
    big(new BigInteger("1234567890".repeat(300)));
    for (String s : new String[] {"", "-", "+", "1-", "--1", "1+2", "-+1", "a", "12a", "1234567890123a", "1234567890 ", " 1", "0x1", "\u0663\u0664", "-\uff11\uff10"}) {
      attempt(() -> big(new BigInteger(s)));
      attempt(() -> big(new BigInteger(s, 16)));
    }
    attempt(() -> new BigInteger("1", 1));
    attempt(() -> new BigInteger("1", 37));
    section("text");

    MathContext[] contexts = {MathContext.DECIMAL32, MathContext.DECIMAL64, MathContext.DECIMAL128, new MathContext(1), new MathContext(50, RoundingMode.CEILING),
        new MathContext(19, RoundingMode.DOWN), new MathContext(18, RoundingMode.HALF_EVEN), new MathContext(300, RoundingMode.FLOOR)};
    for (int i = 0; i < 1500; i++) {
      MathContext mc = contexts[i % contexts.length];
      BigDecimal x = decimal(i), y = decimal(i + 1);
      attempt(() -> add(x.divide(y, mc)));
      attempt(() -> add(x.divide(y)));
      attempt(() -> add(x.divide(y, x.scale() % 30, RoundingMode.HALF_UP)));
      attempt(() -> add(x.divideToIntegralValue(y)));
      attempt(() -> add(x.remainder(y, mc)));
      add(x.multiply(y));
      add(x.multiply(y, mc));
      add(x.add(y));
      add(x.subtract(y, mc));
      attempt(() -> add(x.abs().sqrt(mc)));
      attempt(() -> add(x.multiply(x).sqrt(new MathContext(0))));
      add(x.stripTrailingZeros());
    }
    section("decimal");

    // past the size an operand is converted at, on values that are mostly zeros
    BigInteger wide = BigInteger.ONE.shiftLeft(34_000_000);
    big(wide.multiply(wide));
    big(wide.multiply(wide.negate().subtract(BigInteger.ONE)));
    for (BigInteger q : wide.add(BigInteger.TEN).divideAndRemainder(BigInteger.ONE.shiftLeft(1568))) big(q);
    for (BigInteger q : wide.divideAndRemainder(BigInteger.valueOf(1_000_003))) add(q.bitLength() + " " + q.getLowestSetBit());
    attempt(() -> big(BigInteger.ONE.shiftLeft(1 << 30).pow(2)));
    section("wide");
    // the frames that throw are the JDK's own
    Runnable[] throwing = {() -> BigInteger.TEN.divide(BigInteger.ZERO), () -> BigInteger.TEN.mod(BigInteger.ZERO),
        () -> BigInteger.TEN.modInverse(BigInteger.valueOf(20)), () -> BigDecimal.ONE.divide(BigDecimal.valueOf(3))};
    for (Runnable r : throwing) {
      try {
        r.run();
      } catch (ArithmeticException e) {
        StringBuilder frames = new StringBuilder(e.getMessage()).append(':');
        for (StackTraceElement f : e.getStackTrace()) frames.append(' ').append(f.getClassName()).append('.').append(f.getMethodName()).append(':').append(f.getLineNumber());
        System.out.println(frames.toString().replaceAll("BigNumbers[^ ]*", "-"));
      }
    }
  }

  static BigDecimal decimal(int i) {
    int scale = R.nextInt(41) - 10;
    return switch (i % 5) {
      case 0 -> BigDecimal.valueOf(R.nextInt(2000) - 1000, scale);
      case 1 -> BigDecimal.valueOf(R.nextLong(), scale);
      case 2 -> new BigDecimal(random(1 + R.nextInt(6)), scale);
      case 3 -> BigDecimal.valueOf(Long.MAX_VALUE - R.nextInt(3), scale);
      default -> new BigDecimal(random(R.nextInt(30)), scale);
    };
  }
}
