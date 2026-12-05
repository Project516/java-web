import java.util.Random;

// Numbers to text through every JDK path that formats them, hot enough to
// compile: edge values, powers of two and ten and their neighbors, and random
// bit patterns, into Latin-1 and UTF-16 builders.
public class NumberStrings {
  static long hash;
  // 1e-12 to 1e11, parsed exactly rather than from Math.pow, which may differ by an ulp between platforms
  static final double[] TEN = new double[24];
  static {
    for (int i = 0; i < TEN.length; i++) TEN[i] = Double.parseDouble("1e" + (i - 12));
  }

  static void add(String s) { hash = hash * 31 + s.hashCode(); }

  static void dbl(double d) {
    add(Double.toString(d));
    add(String.valueOf(d));
    add(new StringBuilder().append(d).toString());
    add(new StringBuilder("ж").append(d).toString());
    add("v=" + d);
  }

  static void flt(float f) {
    add(Float.toString(f));
    add(new StringBuilder().append(f).toString());
    add(new StringBuilder("ж").append(f).toString());
    add("v=" + f);
  }

  static void lng(long l) {
    add(Long.toString(l));
    add(new StringBuilder("ж").append(l).toString());
    add(Integer.toString((int) l));
    add(new StringBuilder("ж").append((int) l).toString());
    add(String.valueOf((short) l) + (byte) l);
  }

  public static void main(String[] args) {
    double[] ds = {0.0, -0.0, Double.MIN_VALUE, -Double.MIN_VALUE, Double.MAX_VALUE, Double.MIN_NORMAL, 1e23, 2e23, 1e7,
        9999999.999999998, 1e-3, 9.999999999999998e-4, 0.1, 0.3, 1.0 / 3, 100.0, 1e21, 1e22, 4.9e-324, 9.9e-324,
        Double.NaN, Double.POSITIVE_INFINITY, Double.NEGATIVE_INFINITY, 0.5, 2.5, 9007199254740993.0};
    float[] fs = {0f, -0f, Float.MIN_VALUE, Float.MAX_VALUE, Float.MIN_NORMAL, 1e7f, 1e-3f, 0.1f, 1f / 3, 16777217f,
        Float.NaN, Float.NEGATIVE_INFINITY, 1.0E10f, 3.4028235e38f};
    long[] ls = {0, 1, -1, 9, 10, -10, 99, 100, Long.MAX_VALUE, Long.MIN_VALUE, Integer.MAX_VALUE, Integer.MIN_VALUE, 1234567890123456789L};
    for (double d : ds) System.out.println(d + " " + -d + " " + (float) d);
    for (float f : fs) System.out.println(f + " " + -f);
    for (long l : ls) System.out.println(l + " " + (int) l + " " + Long.toString(-l));
    for (int e = -1074; e <= 1023; e++) {
      double p = Math.scalb(1.0, e);
      dbl(p);
      dbl(Math.nextUp(p));
      dbl(Math.nextDown(p));
    }
    for (int e = -149; e <= 127; e++) {
      float p = Math.scalb(1f, e);
      flt(p);
      flt(Math.nextUp(p));
      flt(Math.nextDown(p));
    }
    for (int e = -325; e <= 308; e++) dbl(Double.parseDouble("1e" + e));
    System.out.println("edges " + hash);
    Random r = new Random(7);
    for (int i = 0; i < 100000; i++) {
      dbl(Double.longBitsToDouble(r.nextLong()));
      flt(Float.intBitsToFloat(r.nextInt()));
      dbl(r.nextDouble() * TEN[r.nextInt(24)]);
      flt((float) (r.nextDouble() * TEN[5 + r.nextInt(14)]));
      lng(r.nextLong() >> r.nextInt(64));
    }
    System.out.println("random " + hash);
  }
}
