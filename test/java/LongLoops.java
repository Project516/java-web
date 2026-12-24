import java.util.concurrent.atomic.AtomicLong;

// Longs that live through the turns of a loop, on each way out of one:
// jumps, returns, exceptions, calls and the end of the thread's slice. Every
// method runs enough times to compile, and once long enough to compile from
// inside its loop.
public class LongLoops {
    static long[] data = new long[64];
    static long shared;

    static long count(int n) {
        long c = 0;
        for (long i = 0; i < n; i++) if ((i & 3) == 0) c++;
        return c;
    }

    static long fib(int n) {
        long a = 0, b = 1;
        for (int i = 0; i < n; i++) { long t = a + b; a = b; b = t; }
        return a;
    }

    static long mix(int n) {
        long s = 42, r = 0;
        for (int i = 0; i < n; i++) {
            long z = (s += 0x9E3779B97F4A7C15L);
            z = (z ^ (z >>> 30)) * 0xBF58476D1CE4E5B9L;
            z = (z ^ (z >>> 27)) * 0x94D049BB133111EBL;
            r += z ^ (z >>> 31);
            r = Long.rotateLeft(r, i) - (r >> 7) + (r / (z | 1)) - (r % 1000003) + (~z << 3 | i);
        }
        return r;
    }

    // jumps from an inner loop to an outer one, and out of both
    static long labels(int n) {
        long s = 1, t = 7;
        outer:
        for (long i = 0; i < n; i++) {
            long u = i;
            for (long j = 0; j < 9; j++) {
                u = u * 31 + j;
                if ((u & 15) == 3) { t += u; continue outer; }
                if (u == 0x7fffffffL) break outer;
                if (t == 12345678901L) return s ^ u;
                s += u ^ t;
            }
            s ^= u;
            if (i == n - 2) break;
        }
        return s * 31 + t;
    }

    static long step(long x, int depth) {
        long r = x;
        for (int i = 0; i < 3; i++) r = r * 33 + i;
        return depth == 0 ? r : step(r, depth - 1) + r;
    }

    // calls between and inside loops, to methods with loops of their own
    static long calls(int n) {
        long a = n, b = 3;
        for (int i = 0; i < n; i++) {
            for (int j = 0; j < 5; j++) { a += b * j; b ^= a << 1; }
            a += step(b, 3);
            for (long k = 5; k > 0; k--) b -= a >>> k;
        }
        return a ^ b;
    }

    // exceptions thrown in a loop and caught in it, around it, and by the caller
    static long caught(int n) {
        long s = 0, last = -1;
        for (int i = 0; i < n; i++) {
            try {
                s += i * 3L;
                last = s;
                s += data[i % 67];
                s += 100L / (i % 11);
            } catch (ArithmeticException e) {
                s = s * 3 + last;
            } catch (ArrayIndexOutOfBoundsException e) {
                s -= last + e.getClass().getName().length();
            } finally {
                last ^= s;
            }
        }
        return s ^ last;
    }

    static long around(int n) {
        long s = 5, i = 0;
        try {
            for (; ; i++) { s = s * 7 + i; if (i > n) s += data[(int) i + 64]; }
        } catch (ArrayIndexOutOfBoundsException e) {
            return s ^ i;
        }
    }

    static long thrower(int n) {
        long s = 9;
        for (long i = n; ; i--) { s = s * 5 + 1000 / i; shared = s; }
    }

    // slots that hold a long in one block and something else in another
    static long slots(int n) {
        long r = 0;
        { long a = n; for (int i = 0; i < n; i++) a = a * 3 + 1; r += a; }
        { String a = "x" + n; for (int i = 0; i < 2; i++) r += a.length(); }
        { double a = n; for (int i = 0; i < n; i++) a = a * 0.5 + 1; r += (long) (a * 1000); }
        { int a = 0, b = 1; for (int i = 0; i < n; i++) { a += b; b ^= a; } r += a; }
        { long a = r; do { a >>>= 1; r++; } while (a != 0); }
        return r;
    }

    static long params(long x, int n, long y) {
        while (n-- > 0) { x += y; y ^= x >>> 3; if (x < y) x -= 5; else if (x > y) y--; }
        return x - y;
    }

    static long arrays(int n) {
        long[] a = new long[33];
        long s = 1;
        for (int i = 0; i < n; i++) { s += a[i % 33] ^ i; a[(i * 7) % 33] = s; }
        for (long v : a) s = s * 31 + v;
        return s;
    }

    static long casts(int n) {
        long s = 0; int k = 1; double d = 1; float f = 1;
        for (int i = 0; i < n; i++) { s += k; k = (int) (s * 7) + i; d += s; f += (float) s; s ^= (long) d; s += (long) f; if (d > 1e17) { d = 1; f = 1; } }
        return s;
    }

    // ints of every sign and source, widened into each kind of use, in a loop without calls
    static long widened(int n) {
        long r = 0, x = 0;
        int[] edges = {0, 1, -1, Integer.MIN_VALUE, Integer.MAX_VALUE, -12345};
        byte b = -128; short h = -32768; char c = 65535;
        for (int i = 0; i < n; i++) {
            int k = edges[i % edges.length] + (i >> 3);
            x = k;
            shared = k;
            data[i & 63] = k;
            r = r * 31 + (long) k * 0x9E3779B97F4A7C15L + (x >>> 7) + shared + data[i & 63];
            r ^= (long) k << (i & 70);
            r += Math.max((long) k, r >> 9) + -(long) k / 7;
            r += (long) b * r + (long) h + (long) c + (k < r ? 1 : 0);
        }
        return r ^ x;
    }

    static long widenedForCalls(int n) {
        long r = 0;
        for (int i = 0; i < n; i++) {
            int k = i % 3 == 0 ? Integer.MIN_VALUE + i : 7 - i;
            r = r * 31 + step(k, 0) + Long.valueOf(k).hashCode() + Long.toString(k).length();
        }
        return r;
    }

    static long all(int n) {
        long r = count(n) + 31 * fib(n);
        r = r * 31 + mix(n);
        r = r * 31 + labels(n);
        r = r * 31 + calls(n);
        r = r * 31 + caught(n);
        r = r * 31 + around(n);
        try { thrower(n); } catch (ArithmeticException e) { r = r * 31 + shared; }
        r = r * 31 + slots(n);
        r = r * 31 + params(n, n, 1234567890123L);
        r = r * 31 + arrays(n);
        r = r * 31 + widened(n);
        r = r * 31 + widenedForCalls(n);
        return r * 31 + casts(n);
    }

    public static void main(String[] args) throws Exception {
        for (int i = 0; i < data.length; i++) data[i] = i * 0x9E3779B97F4A7C15L;
        long h = 0;
        for (int i = 0; i < 4000; i++) h = h * 31 + all(i % 50 + 1);
        System.out.println(h);
        int n = 200_000;
        System.out.println(count(n) + " " + fib(n) + " " + mix(n) + " " + labels(n) + " " + calls(n / 10));
        System.out.println(caught(n / 10) + " " + around(n) + " " + slots(n) + " " + params(-5, n, 77) + " " + arrays(n) + " " + casts(n) + " " + widened(n) + " " + widenedForCalls(n / 10));
        // threads that take turns inside these loops
        AtomicLong sum = new AtomicLong();
        Thread[] ts = new Thread[8];
        for (int t = 0; t < ts.length; t++) {
            int id = t;
            Runnable r = () -> {
                long own = 0;
                for (int i = 0; i < 6; i++) own = own * 31 + count(30_000 + id) + fib(30_000 + id) + mix(9_000 + id) + labels(20_000 + id) + params(id, 30_000, i);
                sum.addAndGet(own * (id + 1));
            };
            ts[t] = id % 2 == 0 ? new Thread(r) : Thread.ofVirtual().unstarted(r);
        }
        for (Thread t : ts) t.start();
        for (Thread t : ts) t.join();
        System.out.println(sum.get());
    }
}
