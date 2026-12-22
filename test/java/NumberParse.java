import java.math.BigDecimal;
import java.util.Random;

// Text to long, double and float: the grammar's corners and error messages,
// random and malformed strings, and decimals at or next to the halfway point
// between two floats or doubles.
public class NumberParse {
  static long hash;

  static void add(String s) { hash = hash * 31 + s.hashCode(); }

  static String parse(int kind, String s, int radix) {
    try {
      return switch (kind) {
        case 0 -> Long.toString(Long.parseLong(s));
        case 1 -> Long.toString(Long.parseLong(s, radix));
        case 2 -> Long.toHexString(Double.doubleToRawLongBits(Double.parseDouble(s)));
        default -> Integer.toHexString(Float.floatToRawIntBits(Float.parseFloat(s)));
      };
    } catch (NumberFormatException | NullPointerException e) {
      return e.getClass().getSimpleName() + ": " + (e instanceof NumberFormatException ? e.getMessage() : "");
    }
  }

  static void all(String s) {
    for (int kind = 0; kind < 4; kind++) add(parse(kind, s, 16));
  }

  static void show(String s) {
    System.out.println("[" + s + "] " + parse(0, s, 10) + " | " + parse(1, s, 36) + " | " + parse(2, s, 0) + " | " + parse(3, s, 0));
  }

  public static void main(String[] args) {
    String[] shown = {"", " ", "0", "-0", "+0", "1", "-1", "+1", "-", "+", "--1", "+-1", " 1", "1 ", "\t\n 1.5 \r", "\u00001", "1\u00a0",
        "007", "1.", ".5", ".", "-.", "1..2", "1.2.3", "1e", "1e+", "1e-", "e5", "1e5", "1E+05", "1e-05", "1e+x", "1e5.0",
        "1f", "1F", "1d", "1D", "1.5e3d", "1fd", "1 f", "d", "NaN", "-NaN", "+NaN", "NaNf", " NaN ", "nan", "Na", "NaNN",
        "Infinity", "-Infinity", "+Infinity", "Inf", "infinity", "Infinityd", " Infinity x", "0x", "0x1", "0x1p4", "0X1.8P-2",
        "-0x.1p+1d", "0x1.p", "0xp1", "1p4", "1_000", "1,5", "0b1", "9223372036854775807", "9223372036854775808",
        "-9223372036854775808", "-9223372036854775809", "+9223372036854775807", "99999999999999999999999", "1234567890123",
        "000000000000000000000000000001", "1e400", "-1e400", "1e-400", "4.9e-324", "2.47e-324", "2.4703282292062327e-324",
        "1e999999999999999999", "1e-999999999999999999", "0e999999999999", "0.000e-99", "1.7976931348623157e308",
        "1.7976931348623159e308", "3.4028235e38", "3.4028236e38", "1.4e-45", "7e-46", "abc", "z", "Zz", "\u0661\u0662\u0663",
        "-\u0665", "\uff11\uff12", "\uff21f", "1\u0662", "\u4e00", "\ud835\udfd9", "12\ud800"};
    for (String s : shown) show(s);
    show(null);
    for (int radix : new int[] {-1, 0, 1, 2, 10, 16, 36, 37, Integer.MIN_VALUE}) {
      System.out.println(radix + " " + parse(1, "101", radix) + " " + parse(1, "", radix) + " " + parse(1, "-", radix) + " " + parse(1, "9", radix));
    }

    Random r = new Random(5);
    for (int i = 0; i < 4000; i++) {
      long v = r.nextLong() >> r.nextInt(64);
      int radix = 2 + r.nextInt(35);
      String s = Long.toString(v, radix);
      add(parse(1, s, radix));
      add(parse(1, s + r.nextInt(10), radix));
      add(parse(1, "-" + "0".repeat(r.nextInt(30)) + s.replace("-", ""), radix));
      add(parse(0, Long.toString(v), 10));
      add(parse(0, v + "0", 10));
    }
    System.out.println("longs " + hash);

    // round trips, and more digits than round trips need
    for (int i = 0; i < 4000; i++) {
      double d = Double.longBitsToDouble(r.nextLong());
      float f = Float.intBitsToFloat(r.nextInt());
      all(Double.toString(d));
      all(Float.toString(f));
      if (Double.isFinite(d)) add(parse(2, new BigDecimal(d).toString(), 0));
      if (Float.isFinite(f)) add(parse(3, new BigDecimal(f).toString(), 0));
    }
    System.out.println("round trips " + hash);

    // exactly halfway between neighbors, and a hair to either side
    for (int i = 0; i < 4000; i++) {
      int bits = i < 100 ? i : i < 200 ? 0x7f7fffff - (i - 100) : i < 300 ? 0x00800000 + i - 250 : r.nextInt() & 0x7fffffff;
      float f = Float.intBitsToFloat(bits);
      if (!Float.isFinite(f)) continue;
      BigDecimal up = Float.isFinite(Math.nextUp(f)) ? new BigDecimal(Math.nextUp(f)) : new BigDecimal(0x1p128);
      BigDecimal mid = new BigDecimal(f).add(up).divide(BigDecimal.valueOf(2));
      near(3, i % 2 == 0 ? "" : "-", mid);
      double d = Math.abs(Double.longBitsToDouble(r.nextLong()));
      if (Double.isFinite(Math.nextUp(d))) near(2, "", new BigDecimal(d).add(new BigDecimal(Math.nextUp(d))).divide(BigDecimal.valueOf(2)));
    }
    System.out.println("halfway " + hash);

    // hex floats around the ties, the subnormals and overflow
    int[] binades = {-1080, -1074, -1023, -1022, -150, -149, -127, -126, -60, 0, 60, 127, 128, 1023, 1024};
    for (int i = 0; i < 30000; i++) {
      StringBuilder digits = new StringBuilder();
      for (int n = 1 + r.nextInt(i % 5 == 0 ? 40 : 16); n > 0; n--) {
        digits.append(Character.forDigit(r.nextInt(3) == 0 ? (r.nextBoolean() ? 0 : 8) : r.nextInt(16), 16));
      }
      int point = r.nextInt(digits.length() + 1);
      // the exponent that puts the leading digit near one of the binades
      int exponent = binades[r.nextInt(binades.length)] - 4 * point + r.nextInt(9) - 4;
      digits.insert(point, r.nextBoolean() ? "." : "");
      String s = (r.nextBoolean() ? "0x" : "-0X") + digits + (r.nextBoolean() ? "p" : "P") + exponent + (i % 7 == 0 ? "f" : "");
      add(parse(2, s, 0));
      add(parse(3, s, 0));
    }
    for (String s : new String[] {"0x1p99999999999999", "0x1p-99999999999999", "-0x0p99999999999999", "0x" + "f".repeat(5000) + "p-19990",
        "0x." + "0".repeat(5000) + "1p20001", "0x1.fffffffffffff8p1023", "0x1.fffffffffffff7ffp1023", "0x1.ffffffp127", "0x1.fffffefffp127"}) {
      all(s);
    }
    System.out.println("hex " + hash);

    String alphabet = "0123456789012345678901234567890123456789..eE+-+-fFdDxXpPaAzN \t\n_";
    String[] parts = {"NaN", "Infinity", "0x", "e-3", "1.5", " ", "0", "922337203685477580"};
    for (int i = 0; i < 30000; i++) {
      StringBuilder sb = new StringBuilder();
      for (int n = r.nextInt(12); n > 0; n--) {
        if (r.nextInt(8) == 0) sb.append(parts[r.nextInt(parts.length)]);
        else sb.append(alphabet.charAt(r.nextInt(alphabet.length())));
      }
      all(sb.toString());
    }
    System.out.println("garbage " + hash);

    for (int len : new int[] {19, 20, 100, 800, 1200, 100000}) {
      String digits = "123456789".repeat(len / 9 + 1).substring(0, len);
      all(digits);
      all("0." + digits);
      all(digits + "e-" + len);
      all("0".repeat(len) + "." + "0".repeat(len) + "7e" + len);
      System.out.println("long " + len + " " + hash);
    }
    try {
      Double.parseDouble("x".repeat(2000));
    } catch (NumberFormatException e) {
      System.out.println(e.getMessage().length() + " " + e.getMessage().hashCode());
    }
    System.out.println(Double.valueOf("2.5") + " " + Float.valueOf(" -3e2 ") + " " + Long.valueOf("-77") + " " + new BigDecimal("1.25").doubleValue());
    // the frames that throw are the JDK's own
    for (int kind = 0; kind < 4; kind++) {
      try {
        if (kind == 0) Long.parseLong("x");
        else if (kind == 1) Long.valueOf("12z", 16);
        else if (kind == 2) Double.parseDouble("x");
        else Float.valueOf("1..");
      } catch (NumberFormatException e) {
        for (StackTraceElement f : e.getStackTrace()) System.out.print(f.getClassName() + "." + f.getMethodName() + " ");
        System.out.println();
      }
    }
  }

  static void near(int kind, String sign, BigDecimal mid) {
    String exact = mid.toString(), plain = mid.toPlainString();
    add(parse(kind, sign + exact, 0));
    add(parse(kind, sign + plain, 0));
    BigDecimal hair = BigDecimal.ONE.movePointLeft(mid.scale() + 3);
    add(parse(kind, sign + mid.add(hair), 0));
    add(parse(kind, sign + mid.subtract(hair), 0));
    add(parse(kind, sign + plain + (plain.contains(".") ? "" : ".") + "0".repeat(20) + "1", 0));
  }
}
