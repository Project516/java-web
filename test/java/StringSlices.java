import java.util.Arrays;

public class StringSlices {
  static void show(String what, String[] parts) {
    StringBuilder sb = new StringBuilder(what).append(' ').append(parts.length).append(':');
    for (String p : parts) sb.append('[').append(p).append(']').append(p.length()).append(' ').append(p.hashCode()).append(';');
    System.out.println(sb);
  }

  static void show(String what, StringBuilder sb) {
    System.out.println(what + " " + sb.length() + " " + sb.capacity() + " " + sb + " " + sb.toString().hashCode());
  }

  static void sub(String s, int begin, int end) {
    try {
      String r = s.substring(begin, end);
      System.out.println("[" + r + "] " + r.length() + " " + (r == s) + " " + (r == ""));
    } catch (StringIndexOutOfBoundsException e) {
      System.out.println(e.getMessage());
    }
  }

  public static void main(String[] args) {
    String latin = "a,bb,,ccc,é,", wide = "中,ab,文字,😀,,", mixed = "ab,cd,中";
    for (String s : new String[] {"", ",", ",,,", "abc", latin, wide, mixed, "x".repeat(300) + "," + "y".repeat(300)}) {
      for (int limit : new int[] {-1, 0, 1, 2, 3, 100}) show("limit " + limit, s.split(",", limit));
      show("delimiters", s.splitWithDelimiters(",", 0));
      show("delimiters 2", s.splitWithDelimiters(",", 2));
      String[] one = s.split(",", 1);
      System.out.println((one[0] == s) + " " + (s.split(";")[0] == s));
    }
    show("wide char", wide.split("文"));
    show("wide char in latin1", latin.split("中"));
    show("high byte", "a\u00ff b".split("\u00ff"));
    show("nul", "a\0b\0".split("\0"));
    String[] parts = "k=1".split("=");
    System.out.println(parts.getClass().getSimpleName() + " " + Arrays.toString(parts));

    for (String s : new String[] {"", "hello", "中文 abc", "a😀b"}) {
      int n = s.length();
      sub(s, 0, n);
      sub(s, 0, 0);
      sub(s, n, n);
      sub(s, Math.min(1, n), n);
      sub(s, 0, Math.max(0, n - 1));
      sub(s, Math.min(1, n), Math.min(3, n));
      sub(s, -1, n);
      sub(s, 0, n + 1);
      sub(s, 2, 1);
    }
    sub("中文 abc", 3, 6);
    sub("z".repeat(500), 10, 400);

    for (StringBuilder sb : new StringBuilder[] {new StringBuilder(), new StringBuilder(0), new StringBuilder(1), new StringBuilder("中")}) {
      for (int i = 0; i < 40; i++) {
        sb.append((char) ('a' + i % 26));
        if (i % 7 == 0) sb.append(i * 1234567);
        if (i % 11 == 0) sb.append(-i * 123456789012L);
        if (i % 13 == 0) show("step " + i, sb);
      }
      sb.append('é').append('ÿ');
      show("latin1", sb);
      sb.append('中').append(Integer.MIN_VALUE).append(Long.MIN_VALUE).append(0).append(0L).append('\ud83d').append('\ude00');
      show("utf16", sb);
    }

    StringBuffer buf = new StringBuffer(2);
    buf.append(1).append(',').append(2L).append('中').append(3);
    System.out.println(buf + " " + buf.capacity());
  }
}
