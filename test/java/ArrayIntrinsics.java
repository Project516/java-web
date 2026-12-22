import java.util.Arrays;
import java.util.Random;

// Arrays.mismatch, Arrays.equals, hashCode and UTF-8 decoding over the array intrinsics.
public class ArrayIntrinsics {
    static void failing(String what, Runnable r) {
        try {
            r.run();
            System.out.println(what + " ran");
        } catch (RuntimeException e) {
            StackTraceElement[] trace = e.getStackTrace();
            System.out.println(what + " " + e + " " + trace[0] + " " + trace[1]);
        }
    }

    static void fills(Random r) {
        int sum = 0;
        for (int len : new int[] {0, 1, 5, 40, 3000}) {
            int from = len / 3, to = len - len / 4;
            byte[] b = new byte[len]; short[] s = new short[len]; char[] c = new char[len]; int[] i = new int[len]; long[] j = new long[len];
            float[] f = new float[len]; double[] d = new double[len]; boolean[] z = new boolean[len]; Object[] o = new Object[len];
            Arrays.fill(b, (byte) -7); Arrays.fill(s, (short) -300); Arrays.fill(c, '\uffee'); Arrays.fill(i, 1 << 31); Arrays.fill(j, Long.MIN_VALUE + 5);
            Arrays.fill(f, 0.1f); Arrays.fill(d, -0.0); Arrays.fill(z, true); Arrays.fill(o, "x");
            sum = sum * 31 + Arrays.hashCode(b) + Arrays.hashCode(s) + Arrays.hashCode(c) + Arrays.hashCode(i) + Arrays.hashCode(j)
                + Arrays.hashCode(f) + Arrays.hashCode(d) + Arrays.hashCode(z) + Arrays.hashCode(o);
            Arrays.fill(b, from, to, (byte) 200); Arrays.fill(s, from, to, (short) 9); Arrays.fill(c, from, to, 'q'); Arrays.fill(i, from, to, r.nextInt());
            Arrays.fill(j, from, to, r.nextLong()); Arrays.fill(f, from, to, Float.NaN); Arrays.fill(d, from, to, r.nextDouble());
            Arrays.fill(z, from, to, false); Arrays.fill(o, from, to, null);
            sum = sum * 31 + Arrays.hashCode(b) + Arrays.hashCode(s) + Arrays.hashCode(c) + Arrays.hashCode(i) + Arrays.hashCode(j)
                + Arrays.hashCode(f) + Arrays.hashCode(d) + Arrays.hashCode(z) + Arrays.hashCode(o);
        }
        System.out.println("fill " + sum);
        int[] five = new int[5];
        Object[] strings = new String[2];
        failing("null", () -> Arrays.fill((int[]) null, 1));
        failing("null range", () -> Arrays.fill((Object[]) null, 0, 1, "x"));
        failing("reversed", () -> Arrays.fill(five, 3, 2, 1));
        failing("negative", () -> Arrays.fill(five, -1, 2, 1));
        failing("past the end", () -> Arrays.fill(five, 10, 12, 1));
        failing("wrong type", () -> Arrays.fill(strings, 1));
        failing("wrong type, empty range", () -> Arrays.fill(strings, 1, 1, 1));
        failing("right type", () -> Arrays.fill(strings, "s"));
        System.out.println(Arrays.toString(five) + Arrays.toString(strings));
    }

    public static void main(String[] args) {
        Random r = new Random(7);
        int sum = 0;
        for (int len = 0; len < 70; len++) {
            for (int diff = -1; diff < len; diff++) {
                byte[] a = new byte[len], b;
                r.nextBytes(a);
                b = a.clone();
                if (diff >= 0) b[diff] ^= 0x40;
                sum += Arrays.mismatch(a, b) * 31 + Arrays.hashCode(a) + Boolean.hashCode(Arrays.equals(a, b));
                short[] s = new short[len], u;
                for (int i = 0; i < len; i++) s[i] = (short) r.nextInt();
                u = s.clone();
                if (diff >= 0) u[diff]++;
                sum += Arrays.mismatch(s, u) * 17 + Arrays.hashCode(s);
                char[] c = new char[len], d;
                for (int i = 0; i < len; i++) c[i] = (char) r.nextInt();
                d = c.clone();
                if (diff >= 0) d[diff]++;
                sum += Arrays.mismatch(c, d) * 13 + Arrays.hashCode(c);
                int[] x = new int[len], y;
                for (int i = 0; i < len; i++) x[i] = r.nextInt();
                y = x.clone();
                if (diff >= 0) y[diff]--;
                sum += Arrays.mismatch(x, y) * 11 + Arrays.hashCode(x);
                long[] p = new long[len], q;
                for (int i = 0; i < len; i++) p[i] = r.nextLong();
                q = p.clone();
                if (diff >= 0) q[diff]++;
                sum += Arrays.mismatch(p, q) * 7;
            }
        }
        System.out.println(sum);
        fills(r);
        // equal and different bytes at offsets that are aligned differently
        byte[] left = new byte[400], right = new byte[403];
        r.nextBytes(left);
        for (int by = 0; by < 4; by++) {
            System.arraycopy(left, 0, right, by, 400);
            for (int at : new int[] {-1, 0, 63, 64, 65, 200, 399}) {
                if (at >= 0) right[by + at]++;
                System.out.print(Arrays.mismatch(left, 0, 400, right, by, by + 400) + " " + Arrays.equals(left, 3, 400, right, by + 3, by + 400) + " ");
                if (at >= 0) right[by + at]--;
            }
        }
        System.out.println();
        String latin = "café plain ascii text", wide = "中文 text é";
        System.out.println(latin.hashCode() + " " + wide.hashCode() + " " + "".hashCode());
        System.out.println(Arrays.mismatch(new byte[100], 10, 90, new byte[100], 0, 80));
        byte[] utf8 = "ascii only then é non ascii".getBytes(java.nio.charset.StandardCharsets.UTF_8);
        System.out.println(new String(utf8, java.nio.charset.StandardCharsets.UTF_8));
        System.out.println(new String(new byte[] {65, 66, 67}, java.nio.charset.StandardCharsets.UTF_8));
        System.out.println(new String(new byte[] {65, (byte) 0xff, 67}, java.nio.charset.StandardCharsets.UTF_8).length());
    }
}
