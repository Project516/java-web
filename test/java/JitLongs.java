// long shifts, conversions and multiplyHigh in compiled code, with shift
// amounts that are constants, constant arguments of inlined callees, sums of
// those, and values only known at run time.
public class JitLongs {
    static final long[] EDGE = {0, 1, -1, Long.MAX_VALUE, Long.MIN_VALUE, 1L << 53, (1L << 53) + 1,
        -(1L << 53) - 1, 0x7fffffffL, 0x80000000L, -0x80000001L, 0xffffffffL, 123456789012345678L,
        -987654321098765432L, (1L << 62) + (1L << 10) + 1};

    static long shl(long x, int n) { return x << n; }
    static long shr(long x, int n) { return x >> n; }
    static long ushr(long x, int n) { return x >>> n; }
    static long shlNext(long x, int n) { return x << (n + 1); }
    static long shrBack(long x, int n) { return x >> (n - 70); }
    static long reassigned(long x, int n) { n += 3; return x >>> n; }

    static long step(long s, int i) {
        long h = 0;
        h ^= s << 7 ^ s >> 45 ^ s >>> 17 ^ s << -3 ^ s >>> 64 ^ s >> 99;
        h ^= shl(s, 13) ^ shr(s, 50) ^ ushr(s, 63) ^ shlNext(s, 62) ^ shrBack(s, 3) ^ reassigned(s, 5);
        h ^= Long.rotateLeft(s, 13) ^ Long.rotateRight(s, 50) ^ Long.rotateLeft(s, i);
        h ^= s << i ^ s >> i ^ s >>> i;
        int x = (int) s;
        h += (long) x + (long) (int) (s >>> 32);
        h += Math.multiplyHigh(s, h) ^ Math.unsignedMultiplyHigh(s, ~h);
        return h;
    }

    public static void main(String[] args) {
        long s = 1, acc = 0;
        double d = 0;
        int k = 0;
        for (int r = 0; r < 20000; r++) {
            s = s * 6364136223846793005L + r;
            acc += step(s, r);
            d += (double) s;
            for (long e : EDGE) {
                k += (int) e;
                d += (double) e;
                acc += step(e, r & 127);
            }
        }
        System.out.println(acc + " " + d + " " + k);
        for (long e : EDGE) {
            System.out.println(e + " " + (int) e + " " + (double) e + " " + (long) (int) e + " " + step(e, 70));
        }
    }
}
