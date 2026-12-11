// System.arraycopy from compiled code: copies, and the exceptions it throws
// with their stack traces, also from a method inlined into its caller.
// HotSpot's C2 intrinsic throws some of them without the native frame once
// it has compiled copy, so HotSpot calls the native every time here.
// java: -XX:+UnlockDiagnosticVMOptions -XX:DisableIntrinsic=_arraycopy
public class ArraycopyCompiled {
    static int copy(Object src, int sp, Object dst, int dp, int n) {
        System.arraycopy(src, sp, dst, dp, n);
        return n;
    }

    static void report(Throwable e) {
        System.out.println(e);
        StackTraceElement[] st = e.getStackTrace();
        for (int i = 0; i < Math.min(3, st.length); i++) System.out.println("  at " + st[i]);
    }

    public static void main(String[] args) {
        int[] a = new int[64];
        int[] b = new int[64];
        Object[] objs = new Object[8];
        String[] strs = new String[8];
        long sum = 0;
        for (int i = 0; i < 200_000; i++) {
            a[i & 63] = i;
            sum += copy(a, i & 31, b, (i + 7) & 31, i & 31);
            sum += b[(i * 3) & 63];
            objs[i & 7] = "s" + (i & 7);
            System.arraycopy(objs, 0, strs, 0, i & 7);
        }
        System.out.println(sum + " " + String.join(",", strs));
        Object[][] bad = {
            {a, -1, b, 0, 1}, {a, 0, b, 60, 10}, {a, 0, b, 0, -2}, {a, 0, new long[4], 0, 1},
            {"x", 0, b, 0, 1}, {null, 0, b, 0, 1}, {new Object[] {1}, 0, strs, 0, 1},
            {objs, 0, b, 0, 1}, {a, 0, objs, 0, 1},
        };
        for (int round = 0; round < 2; round++) {
            for (Object[] c : bad) {
                try {
                    copy(c[0], (Integer) c[1], c[2], (Integer) c[3], (Integer) c[4]);
                } catch (RuntimeException e) {
                    report(e);
                }
            }
            try {
                System.arraycopy(a, 0, b, 1, 64);
            } catch (RuntimeException e) {
                report(e);
            }
        }
    }
}
