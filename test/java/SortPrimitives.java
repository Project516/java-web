import java.util.*;

// Arrays.sort and parallelSort of primitive arrays, at lengths on both sides of
// the sizes where an implementation changes algorithm.
public class SortPrimitives {
    static final int[] LENGTHS = {0, 1, 2, 65, 3000, 7001, 20000, 70000};

    static long mix(long h, long x) { return h * 1000003 + x; }

    // random values, few distinct values, and already sorted with some out of place
    static long value(Random r, int shape, int i) {
        return switch (shape) {
            case 0 -> r.nextLong();
            case 1 -> r.nextInt(5) - 2;
            default -> i % 101 == 0 ? r.nextInt() : i;
        };
    }

    static float floatValue(long x, int i) {
        return switch (i % 13) {
            case 0 -> 0.0f;
            case 1 -> -0.0f;
            case 2 -> Float.intBitsToFloat(0x7fc00000 | (int) (x & 0xffff));
            case 3 -> Float.intBitsToFloat(0xffc00000 | (int) (x & 0xffff));
            case 4 -> Float.POSITIVE_INFINITY;
            case 5 -> Float.NEGATIVE_INFINITY;
            case 6 -> Float.MIN_VALUE * (x % 3);
            // quiet NaNs only: a JS engine may quiet a signaling one when it copies it
            default -> Float.intBitsToFloat((int) x | ((x & 0x7f800000) == 0x7f800000 ? 0x400000 : 0));
        };
    }

    static double doubleValue(long x, int i) {
        return switch (i % 13) {
            case 0 -> 0.0;
            case 1 -> -0.0;
            case 2 -> Double.longBitsToDouble(0x7ff8000000000000L | (x & 0xffff));
            case 3 -> Double.longBitsToDouble(0xfff8000000000000L | (x & 0xffff));
            case 4 -> Double.POSITIVE_INFINITY;
            case 5 -> Double.NEGATIVE_INFINITY;
            case 6 -> Double.MIN_VALUE * (x % 3);
            default -> Double.longBitsToDouble(x | ((x & 0x7ff0000000000000L) == 0x7ff0000000000000L ? 0x8000000000000L : 0));
        };
    }

    static void sorts(int n, int shape, boolean parallel) {
        Random r = new Random(n * 31L + shape);
        // sort all but the first and last few elements when the array allows it
        int from = n > 8 ? 3 : 0, to = n > 8 ? n - 2 : n;
        byte[] b = new byte[n];
        char[] c = new char[n];
        short[] s = new short[n];
        int[] ints = new int[n];
        long[] longs = new long[n];
        float[] f = new float[n];
        double[] d = new double[n];
        for (int i = 0; i < n; i++) {
            long x = value(r, shape, i);
            b[i] = (byte) x;
            c[i] = (char) x;
            s[i] = (short) x;
            ints[i] = (int) x;
            longs[i] = x;
            f[i] = floatValue(x, i);
            d[i] = doubleValue(x, i);
        }
        if (parallel) {
            Arrays.parallelSort(b, from, to);
            Arrays.parallelSort(c, from, to);
            Arrays.parallelSort(s, from, to);
            Arrays.parallelSort(ints, from, to);
            Arrays.parallelSort(longs, from, to);
            Arrays.parallelSort(f, from, to);
            Arrays.parallelSort(d, from, to);
        } else {
            Arrays.sort(b, from, to);
            Arrays.sort(c, from, to);
            Arrays.sort(s, from, to);
            Arrays.sort(ints, from, to);
            Arrays.sort(longs, from, to);
            Arrays.sort(f, from, to);
            Arrays.sort(d, from, to);
        }
        long[] h = new long[7];
        for (int i = 0; i < n; i++) {
            h[0] = mix(h[0], b[i]);
            h[1] = mix(h[1], c[i]);
            h[2] = mix(h[2], s[i]);
            h[3] = mix(h[3], ints[i]);
            h[4] = mix(h[4], longs[i]);
            h[5] = mix(h[5], Float.floatToRawIntBits(f[i]));
            h[6] = mix(h[6], Double.doubleToRawLongBits(d[i]));
        }
        System.out.println(n + " " + shape + " " + parallel + " " + Arrays.toString(h));
    }

    static void bad(Runnable r) {
        try {
            r.run();
            System.out.println("no exception");
        } catch (RuntimeException e) {
            System.out.println(e.getClass().getSimpleName() + ": " + e.getMessage());
        }
    }

    public static void main(String[] args) {
        for (int n : LENGTHS)
            for (int shape = 0; shape < 3; shape++) {
                sorts(n, shape, false);
                sorts(n, shape, true);
            }
        for (boolean wide : new boolean[] {true, false}) {
            Random r = new Random(7);
            int[] big = new int[600_000];
            for (int i = 0; i < big.length; i++) big[i] = wide ? r.nextInt() : r.nextInt(5) - 2;
            Arrays.sort(big, 3, big.length - 2);
            long h = 0;
            for (int x : big) h = mix(h, x);
            System.out.println("big " + wide + " " + h);
        }
        float[] f = {Float.NaN, 0.0f, -0.0f, 1, -1};
        Arrays.sort(f);
        System.out.println(Arrays.toString(f));
        double[] d = {0.0, Double.NaN, -0.0, -0.0, 0.0};
        Arrays.sort(d);
        System.out.println(Arrays.toString(d));
        bad(() -> Arrays.sort((int[]) null));
        bad(() -> Arrays.sort(new int[3], 2, 1));
        bad(() -> Arrays.sort(new long[3], -1, 2));
        bad(() -> Arrays.parallelSort(new double[3], 0, 4));
    }
}
