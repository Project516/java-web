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
