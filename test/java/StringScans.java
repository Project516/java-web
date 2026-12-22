import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Random;
import java.util.zip.CRC32;
import java.util.zip.CRC32C;
import java.util.zip.Checksum;

// Searching, comparing, copying and summing bytes and chars, at lengths around
// the ones where the natives switch from a loop to wider views.
public class StringScans {
    static final int[] LENGTHS = {0, 1, 2, 3, 4, 7, 8, 15, 31, 32, 33, 34, 63, 64, 65, 66, 67, 68, 127, 128, 129, 300, 1025, 5000};
    static final Random R = new Random(3);
    static long h;

    static void add(long v) { h = h * 31 + v; }

    static void report(String what) {
        System.out.println(what + " " + Long.toHexString(h));
        h = 0;
    }

    // chars from a small alphabet, so searches meet many partial matches; wide adds chars above 0xff
    static String text(int n, boolean wide) {
        char[] c = new char[n];
        for (int i = 0; i < n; i++) c[i] = (char) (R.nextInt(12) == 0 ? 0xe9 : 'a' + R.nextInt(3));
        if (wide) for (int i = 0; i < n; i += 1 + R.nextInt(9)) c[i] = (char) (0x4e00 + R.nextInt(2));
        return new String(c);
    }

    public static void main(String[] args) {
        for (boolean wide : new boolean[] {false, true}) {
            for (int n : LENGTHS) {
                String s = text(n, wide);
                for (int from : new int[] {-1, 0, 1, 5, 31, 32, 33, n - 1, n, n + 3}) {
                    for (int ch : new int[] {'a', 'c', 'z', 0xe9, 0x4e00, 0x4e01, 0x161, -23, 0x1f600}) add(s.indexOf(ch, from));
                    if (from >= 0 && from <= n) for (int to : new int[] {from, n / 2, n}) if (to >= from) add(s.indexOf('c', from, to));
                }
                for (int k = 0; k < 20; k++) {
                    String t = text(R.nextInt(5), R.nextBoolean());
                    add(s.indexOf(t));
                    add(s.indexOf(t, R.nextInt(n + 1)));
                    if (n > 0) {
                        int b = R.nextInt(n);
                        String part = s.substring(b, b + R.nextInt(n - b + 1));
                        add(s.indexOf(part));
                        add(s.contains(part + "q") ? 1 : 0);
                    }
                }
            }
            report((wide ? "utf16" : "latin1") + " indexOf");
            for (int n : LENGTHS) {
                String s = text(n, wide);
                for (int k = 0; k < 12; k++) {
                    char[] c = s.toCharArray();
                    if (n > 0 && k > 0) c[n - 1 - R.nextInt(Math.min(n, 1 + 8 * k))] ^= k % 3 == 0 ? 0x80 : 1;
                    String t = new String(c, 0, n - (k == 11 ? n / 3 : 0));
                    add(Integer.signum(s.compareTo(t)) * 1000L + s.compareTo(t) + t.compareTo(s) * 7L);
                    add(s.equals(t) ? 1 : 0);
                    add(t.hashCode());
                }
            }
            report((wide ? "utf16" : "latin1") + " compare");
            for (int n : LENGTHS) {
                String s = text(n, wide);
                char[] c = new char[n + 9];
                s.getChars(0, n, c, 5);
                add(Arrays.hashCode(c));
                add(Arrays.hashCode(s.getBytes(StandardCharsets.UTF_8)));
                add(new String(c, 5, n).equals(s) ? 1 : 0);
                add(new String(s.getBytes(StandardCharsets.UTF_8), StandardCharsets.UTF_8).equals(s) ? 1 : 0);
                // latin1 text next to a wide char goes through the wide copies
                StringBuilder b = new StringBuilder(s).append('\u4e00').append(s).append(c, 5, n);
                add(b.toString().hashCode());
                b.setLength(b.length() - n);
                b.deleteCharAt(n);
                add(b.toString().hashCode());
                add(b.substring(n / 2).equals(b.toString().substring(n / 2)) ? 1 : 0);
                add(("x" + s).substring(1).equals(s) ? 1 : 0);
            }
            report((wide ? "utf16" : "latin1") + " copy");
        }
        // hits past the end of the range, and before and after its first 32 chars
        for (String pad : new String[] {"", "\u4e00"}) {
            String s = "a".repeat(100) + "b" + "a".repeat(5000) + "bc" + pad;
            for (int to : new int[] {0, 1, 31, 32, 33, 50, 100, 101, 200, 5101, 5102, 5103}) {
                for (int from : new int[] {0, 1, 60, 101, 5101}) {
                    if (from <= to) System.out.print(s.indexOf('b', from, to) + " " + s.indexOf("bc", from, to) + " " + s.indexOf("ab", from, to) + " ");
                }
            }
            char[] c = new char[400];
            for (int from : new int[] {0, 1, 2, 3, 101}) s.getChars(from, from + 300, c, from);
            add(Arrays.hashCode(c));
            // many short ranges of a long string
            String lines = "0123456789,".repeat(20000) + pad;
            for (int i = 0; i + 60 < lines.length(); i += 11) add(lines.indexOf(';', i, i + 50));
            System.out.println(h);
            h = 0;
        }
        // UTF-8 whose only byte above 0x7f is near the end, at each alignment
        for (int n : LENGTHS) {
            for (int off = 0; off < 4; off++) {
                byte[] b = new byte[off + n + 2];
                Arrays.fill(b, (byte) 'q');
                add(new String(b, off, n, StandardCharsets.UTF_8).hashCode());
                for (int back : new int[] {0, 1, 5, 64}) {
                    if (back > n) continue;
                    byte[] w = b.clone();
                    w[off + n - back] = (byte) 0xc3;
                    w[off + n - back + 1] = (byte) 0xa9;
                    String s = new String(w, off, n - back + 2 <= w.length - off ? n - back + 2 : n, StandardCharsets.UTF_8);
                    add(s.hashCode() + s.length());
                }
            }
        }
        report("decode");
        // text natives take as JS strings: class names, properties, interned strings
        for (String t : new String[] {"plain", "x".repeat(23), "x".repeat(24), "x".repeat(300), "\u00e9".repeat(30), "\u4e2d\u6587".repeat(20),
            "\ufeffbom" + "\u4e2d".repeat(30), "\ud83d\ude00".repeat(20), "lone\ud83d".repeat(10) + "\u4e2d", "\ude00" + "\u4e2d".repeat(40)}) {
            String copy = new String(t.toCharArray());
            System.setProperty("scan." + t.length(), copy);
            add(copy.intern() == new String(t.toCharArray()).intern() ? 1 : 0);
            add(copy.intern().equals(t) ? t.hashCode() : 0);
            try {
                Class.forName(t);
            } catch (ClassNotFoundException e) {
                add(e.getMessage().equals(t) ? e.getMessage().hashCode() : 0);
            }
        }
        report("text");
        for (Checksum sum : new Checksum[] {new CRC32(), new CRC32C()}) {
            for (int n : LENGTHS) {
                byte[] data = new byte[n + 11];
                R.nextBytes(data);
                for (int off : new int[] {0, 1, 3, 8, 11}) {
                    sum.update(data, off, n);
                    add(sum.getValue());
                }
                ByteBuffer direct = ByteBuffer.allocateDirect(n + 11).put(data).position(3);
                sum.update(direct);
                add(sum.getValue() + direct.position());
                sum.update(ByteBuffer.wrap(data).position(2).slice());
                sum.update(ByteBuffer.wrap(data).asReadOnlyBuffer());
                sum.update(n);
                add(sum.getValue());
            }
            report(sum.getClass().getSimpleName());
        }
        for (int n : LENGTHS) {
            byte[] a = new byte[n + 4], b;
            R.nextBytes(a);
            for (int k = 0; k < 16; k++) {
                b = a.clone();
                if (n > 0 && k > 0) b[Math.max(0, n - k * k)]++;
                add(Arrays.mismatch(a, b));
                add(Arrays.compare(a, b));
                add(Arrays.equals(a, k % 4, n + 4, b, k % 4, n + 4) ? 1 : 0);
                add(ByteBuffer.wrap(a).mismatch(ByteBuffer.wrap(b)));
            }
        }
        report("mismatch");
    }
}
