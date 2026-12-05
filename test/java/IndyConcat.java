import java.util.ArrayList;
import java.util.List;

// String concatenation as javac compiles it by default, through
// StringConcatFactory: every argument type, nulls, wide characters, recipe
// constants, toString order and exceptions, run hot enough to compile.
public class IndyConcat {
  static final List<String> calls = new ArrayList<>();

  record Named(String name) {
    @Override public String toString() {
      calls.add(name);
      if (name.equals("boom")) throw new IllegalStateException("toString of " + name);
      return name == null ? null : "<" + name + ">";
    }
  }

  static String ints(int i, short s, byte b, long l) { return "i=" + i + " s=" + s + " b=" + b + " l=" + l; }
  static String chars(char c, boolean z) { return "c=" + c + c + " z=" + z; }
  static String floats(float f, double d) { return "f=" + f + " d=" + d; }
  static String objects(Object o, String s, CharSequence cs, int[] a) { return o + "|" + s + "|" + cs + "|" + (a == null ? "null" : a.length); }
  static String wide(String s, int i) { return "漢字 " + s + " ÿ " + i; }
  static String constants(int i) { return "tag\u0001" + i + "\u0002end"; }
  static String only(int i) { return "" + i; }
  static String nothing(String a, String b) { return a + b; }
  static String order(Object a, Object b, Object c) { return a + "," + b + "," + c; }

  public static void main(String[] args) {
    int[] ints = {0, 1, -1, 7, -10, 99, 100, 12345, -98765, Integer.MAX_VALUE, Integer.MIN_VALUE};
    long[] longs = {0, -1, 1234567890123L, Long.MAX_VALUE, Long.MIN_VALUE};
    char[] cs = {'a', 'ÿ', 'Ā', '漢', '\0', '\uD83D'};
    float[] fs = {0f, -0f, 1f, 0.1f, 1e10f, 1.5e-5f, Float.NaN, Float.NEGATIVE_INFINITY, Float.MAX_VALUE};
    double[] ds = {0, -0.0, 1, 0.1, 1e7, 1e-3, 123456789.125, Double.NaN, Double.POSITIVE_INFINITY, Double.MIN_VALUE};
    String[] ss = {"", "x", "café", "漢字 😀", null};
    long hash = 0;
    for (int round = 0; round < 2000; round++) {
      for (int k = 0; k < ints.length; k++) {
        int i = ints[k] + round;
        hash = hash * 31 + ints(i, (short) i, (byte) i, longs[k % longs.length] - round).hashCode();
        hash = hash * 31 + chars(cs[(k + round) % cs.length], (i & 1) == 0).hashCode();
        hash = hash * 31 + floats(fs[k % fs.length], ds[(k + round) % ds.length]).hashCode();
        hash = hash * 31 + wide(ss[k % ss.length], i).hashCode() + constants(i).hashCode() + only(i).hashCode();
        hash = hash * 31 + objects(k % 3 == 0 ? null : Integer.valueOf(i), ss[(k + 1) % ss.length], ss[k % ss.length], k % 4 == 0 ? null : new int[k]).hashCode();
        hash = hash * 31 + nothing(ss[k % ss.length], ss[(k + round) % ss.length]).hashCode();
      }
    }
    System.out.println(hash);
    for (int i : ints) System.out.println(ints(i, (short) i, (byte) i, i * 3L) + " " + only(i) + " " + constants(i));
    for (long l : longs) System.out.println(ints(0, (short) 0, (byte) 0, l));
    for (char c : cs) System.out.println(chars(c, c > 'z').length() + " " + chars(c, true).hashCode());
    for (int k = 0; k < fs.length; k++) System.out.println(floats(fs[k], ds[k]));
    for (String s : ss) System.out.println(wide(s, 5) + " " + nothing(s, s) + " " + objects(s, s, s, new int[2]));
    System.out.println(order(new Named("a"), new Named("b"), new Named("c")) + " " + calls);
    calls.clear();
    try {
      order(new Named("a"), new Named("boom"), new Named("c"));
    } catch (IllegalStateException e) {
      System.out.println(e.getMessage() + " " + calls);
    }
    String s = nothing("a", "b");
    System.out.println((s == "ab") + " " + (s.intern() == "ab") + " " + nothing("漢", "").equals("漢") + " " + constants(1).length());
  }
}
