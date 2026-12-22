import java.lang.reflect.Method;
import java.util.concurrent.locks.LockSupport;

// Loops in compiled methods: nesting, labeled jumps, handlers, switches,
// calls that leave compiled code, blocking, and the thread's slice. Every
// method runs enough times to compile, and once long enough to compile
// from inside its loop.
public class JitLoops {
    static int nested(int n) {
        int sum = 0;
        outer:
        for (int i = 0; i < n; i++) {
            for (int j = 0; j < n; j++) {
                if (j == i) continue outer;
                if (i + j > 3 * n / 2) break outer;
                int k = 0;
                while (true) {
                    if (++k > j) break;
                    sum += k ^ i;
                }
                sum += i * j;
            }
            sum++;
        }
        return sum;
    }

    static long labeled(int n) {
        long s = 0;
        a:
        for (int i = 0; i < n; i++) {
            b:
            for (int j = 0; j < n; j++) {
                for (int k = 0; k < n; k++) {
                    if (k == 3) continue b;
                    if (j == 4) continue a;
                    if (i == 6) break a;
                    s += i * 100 + j * 10 + k;
                }
            }
        }
        return s;
    }

    static int doWhile(int n) {
        int i = 0, s = 0;
        do {
            s += i % 3;
            i += 2;
            if (s > 50) s -= 7;
        } while (i < n);
        return s;
    }

    static int tryInLoop(int n) {
        int s = 0;
        for (int i = 0; i < n; i++) {
            try {
                if (i % 5 == 0) throw new IllegalStateException("x" + i);
                if (i % 7 == 0) s += 1 / (i % 7);
                int[] a = new int[2];
                s += a[i % 3];
            } catch (IllegalStateException e) {
                s += e.getMessage().length();
            } catch (ArithmeticException e) {
                s += 100;
            } catch (ArrayIndexOutOfBoundsException e) {
                s += 1000;
                continue;
            } finally {
                s++;
            }
            s += 2;
        }
        return s;
    }

    static int loopInTry(int n) {
        int s = 0;
        try {
            for (int i = 0; ; i++) {
                if (i > n) throw new RuntimeException("done");
                s += i;
                for (int j = 0; j < 3; j++) s ^= j;
            }
        } catch (RuntimeException e) {
            s += e.getMessage().length();
        }
        return s;
    }

    static int nestedTry(int n) {
        int s = 0;
        for (int i = 0; i < n; i++) {
            for (int j = 0; j < 4; j++) {
                try {
                    if ((i + j) % 3 == 0) throw new IllegalArgumentException();
                    s += j;
                } catch (IllegalArgumentException e) {
                    s += 10;
                    if (j == 3) break;
                }
            }
            s++;
        }
        return s;
    }

    static int switches(int n) {
        int s = 0;
        for (int i = 0; i < n; i++) {
            switch (i & 7) {
                case 0: s += 1; break;
                case 1: s += 2;
                case 2: s += 3; break;
                case 3: continue;
                case 5: s -= 4; break;
                default: s ^= i;
            }
            switch (i % 3 == 0 ? 1000 : i % 3 == 1 ? 5 : -7) {
                case 1000: s += 9; break;
                case 5: s += 11; break;
                case -7: s += 13; break;
                default: break;
            }
            s++;
        }
        return s;
    }

    static String stringSwitch(int n) {
        StringBuilder sb = new StringBuilder();
        String[] words = {"a", "bb", "ccc", "a", "zz"};
        for (int i = 0; i < n; i++) {
            switch (words[i % words.length]) {
                case "a" -> sb.append('1');
                case "bb" -> sb.append('2');
                case "ccc" -> { if (i % 2 == 0) continue; sb.append('3'); }
                default -> sb.append('0');
            }
        }
        return sb.toString();
    }

    static synchronized int bump(int x) { return x + 1; }

    synchronized int inst(int x) { return x ^ 3; }

    static int syncLoop(int n) {
        int s = 0;
        JitLoops o = new JitLoops();
        StringBuffer sb = new StringBuffer();
        for (int i = 0; i < n; i++) {
            s = bump(s);
            s = o.inst(s);
            synchronized (o) { s += i; }
            sb.append(i % 10);
        }
        return s + sb.length() + sb.charAt(n / 2);
    }

    static int thrower(int i) {
        if (i == 700) throw new IllegalArgumentException("boom " + i);
        return i;
    }

    static int throwOut(int n) {
        int s = 0;
        for (int i = 0; i < n; i++) s += thrower(i);
        return s;
    }

    static int throwOutNested(int n) {
        int s = 0;
        for (int i = 0; i < 3; i++) {
            for (int j = 0; j < n; j++) s += thrower(j);
        }
        return s;
    }

    static int reflect(int n) throws Exception {
        Method m = JitLoops.class.getDeclaredMethod("plus", int.class, int.class);
        int s = 0;
        for (int i = 0; i < n; i++) s += (Integer) m.invoke(null, i, s & 3);
        return s;
    }

    static int plus(int a, int b) { return a + b; }

    static void nap() {
        try {
            Thread.sleep(0);
        } catch (InterruptedException e) {
            throw new IllegalStateException(e);
        }
    }

    static int blocking(int n) {
        int s = 0;
        for (int i = 0; i < n; i++) {
            nap();
            Thread.yield();
            if (i % 8 == 0) LockSupport.parkNanos(1000);
            s += i;
        }
        return s;
    }

    static int sharedCount;
    static final Object lock = new Object();

    static void contend(int n) {
        for (int i = 0; i < n; i++) {
            synchronized (lock) { sharedCount++; }
        }
    }

    static volatile boolean stop, spinning;

    static long spin() {
        long c = 0;
        while (!stop) {
            c++;
            spinning = true;
        }
        return c;
    }

    static long longLoop(int n) {
        long s = 0;
        for (int i = 0; i < n; i++) s += i ^ (s >>> 3);
        return s;
    }

    // counters that start anywhere, count down, are changed in the body, or share a slot with other types
    static long counters(int n) {
        long h = 0;
        for (int i = -n; i < n; i++) h = h * 31 + i;
        for (int i = n; i > 3; i--) h ^= i;
        for (int i = 0; i < n; i++) {
            if ((i & 5) == 5) i += 2;
            h += i;
        }
        for (int i = 1; i < n; i += 2) h = h * 3 + i;
        for (int i = 0, j = n; i < j; i++, j--) h += i * j;
        for (int i = Integer.MAX_VALUE - 5; i > 0; i++) h++;
        for (byte b = 0; b < 100; b++) h += b;
        return h;
    }

    static long slots(int n) {
        long h = 0;
        for (int k = 0; k < 3; k++) {
            { int a = k; for (int i = 0; i < n; i++) a += i; h += a; }
            { double a = k / 2.0; for (int i = 0; i < n; i++) a = a * 0.5 + i; h = h * 31 + Double.doubleToLongBits(a); }
            { long a = k; for (int i = 0; i < n; i++) a = a * 7 + i; h ^= a; }
            { float a = k; for (int i = 0; i < n; i++) a += i * 0.25f; h = h * 31 + Float.floatToIntBits(a); }
            { String a = "" + k; for (int i = 0; i < n; i += n / 3 + 1) a += i; h += a.hashCode(); }
        }
        return h;
    }

    static double mixed(boolean flag, char c, short s, float f, double d, long l, int n) {
        double sum = -0.0;
        for (int i = 0; i < n; i++) {
            if (flag) sum += d * f;
            sum += (c + s) * 0.5 - l;
            f = -f;
            d = i == n / 2 ? Double.NaN : d + 1;
            if (d != d) d = 3;
            flag = !flag;
        }
        return sum + 1 / sum;
    }

    static volatile boolean released;

    // no call and no lock in the loop: only its turn running out lets the other thread run
    static int countUntilReleased() {
        int i = 0;
        for (; !released; i++) spinning = true;
        return i;
    }

    static int stepsAfterCalls(int n) {
        int s = 0;
        for (int i = 0; i < n; i++) {
            s += Integer.parseInt(Integer.toString(i));
            s ^= String.valueOf(i).hashCode();
            s += Math.max(i, s & 15);
        }
        return s;
    }

    static void run(String name, int small, int big, java.util.function.IntToLongFunction f) {
        // the first call compiles from inside its loops, the later ones are compiled
        long first = f.applyAsLong(big);
        long total = 0;
        for (int r = 0; r < 700; r++) total += f.applyAsLong(small + r % 5);
        System.out.println(name + " " + first + " " + total + " " + f.applyAsLong(big));
    }

    public static void main(String[] args) throws Exception {
        run("nested", 10, 60, JitLoops::nested);
        run("labeled", 8, 60, JitLoops::labeled);
        run("doWhile", 20, 5000, JitLoops::doWhile);
        run("tryInLoop", 20, 4000, JitLoops::tryInLoop);
        run("loopInTry", 20, 5000, JitLoops::loopInTry);
        run("nestedTry", 10, 700, JitLoops::nestedTry);
        run("switches", 30, 5000, JitLoops::switches);
        run("sync", 20, 3000, JitLoops::syncLoop);
        run("long", 1000, 3000000, JitLoops::longLoop);
        run("calls", 20, 3000, JitLoops::stepsAfterCalls);
        run("counters", 40, 5000, JitLoops::counters);
        run("slots", 30, 5000, JitLoops::slots);
        run("mixed", 21, 5000, n -> Double.doubleToLongBits(mixed(n % 2 == 0, 'x', (short) -9, 1.5f, 0.25, n, n)));
        long strings = 0;
        for (int r = 0; r < 600; r++) strings += stringSwitch(20 + r % 3).length();
        System.out.println("stringSwitch " + strings + " " + stringSwitch(3000).hashCode());

        for (int r = 0; r < 600; r++) throwOut(100);
        try {
            throwOut(1000);
        } catch (IllegalArgumentException e) {
            System.out.println("caught " + e.getMessage());
        }
        for (int r = 0; r < 600; r++) throwOutNested(100);
        try {
            throwOutNested(1000);
        } catch (IllegalArgumentException e) {
            System.out.println("caught nested " + e.getMessage());
        }

        long reflected = 0;
        for (int r = 0; r < 600; r++) reflected += reflect(10);
        System.out.println("reflect " + reflected + " " + reflect(3000));

        long napped = 0;
        for (int r = 0; r < 600; r++) napped += blocking(3);
        System.out.println("blocking " + napped + " " + blocking(300));

        Thread[] virtuals = new Thread[8];
        int[] results = new int[virtuals.length];
        for (int v = 0; v < virtuals.length; v++) {
            int id = v;
            virtuals[v] = Thread.ofVirtual().start(() -> {
                int s = 0;
                for (int i = 0; i < 200; i++) {
                    if (i % 20 == id) LockSupport.parkNanos(100_000);
                    if (i % 50 == 0) {
                        try {
                            Thread.sleep(1);
                        } catch (InterruptedException e) {
                            throw new IllegalStateException(e);
                        }
                    }
                    s += i * (id + 1);
                }
                results[id] = s;
            });
        }
        for (Thread v : virtuals) v.join();
        System.out.println("virtual " + java.util.Arrays.toString(results));

        Thread[] workers = new Thread[3];
        for (int w = 0; w < workers.length; w++) (workers[w] = new Thread(() -> contend(30000))).start();
        for (Thread w : workers) w.join();
        System.out.println("contended " + sharedCount);

        long[] sums = new long[2];
        Thread[] longs = new Thread[2];
        for (int w = 0; w < longs.length; w++) {
            int id = w;
            (longs[w] = new Thread(() -> sums[id] = longLoop(2000000 + id))).start();
        }
        for (Thread w : longs) w.join();
        System.out.println("slice " + sums[0] + " " + sums[1]);

        Thread spinner = new Thread(() -> System.out.println("spun " + (spin() > 0)));
        spinner.start();
        // stop only once the loop has run, so it always counts at least once
        while (!spinning) Thread.onSpinWait();
        Thread.sleep(50);
        stop = true;
        spinner.join();
        spinning = false;
        for (int k = 0; k < 3; k++) {
            released = false;
            Thread counter = new Thread(() -> System.out.println("counted " + (countUntilReleased() >= 0)));
            counter.start();
            while (!spinning) Thread.onSpinWait();
            Thread.sleep(20);
            released = true;
            counter.join();
        }
        System.out.println("tryInLoop again " + tryInLoop(100) + " " + nestedTry(50));
    }
}
