import java.util.*;
import java.util.function.*;

// Exceptions through compiled, interpreted, native, synchronized and inlined
// frames, from every place that throws, with what each frame does on the way.
public class ExceptionPaths {
    static class Mine extends RuntimeException { final int n; Mine(int n) { super("mine " + n); this.n = n; } }
    static class Quiet extends Mine { Quiet(int n) { super(n); } @Override public Throwable fillInStackTrace() { return this; } }
    static class Checked extends Exception { Checked(String s, Throwable c) { super(s, c); } }
    static final Mine SHARED = new Quiet(-1);
    static final StringBuilder LOG = new StringBuilder();
    static int count; static Object lock = new Object(); static int[] small = new int[3]; static Object text = "text"; static int zero;

    interface Op { int at(int k); }
    static int down(int d, int k, Op op) { return d == 0 ? op.at(k) : down(d - 1, k, op) + 1; }
    static int fin(int d, int k, Op op) { try { return d == 0 ? op.at(k) : fin(d - 1, k, op) + 1; } finally { count += d; } }
    static int finReturns(int d, int k, Op op) { try { return d == 0 ? op.at(k) : finReturns(d - 1, k, op) + 1; } finally { if (d == 3) return -5; } }
    static int rethrow(int d, int k, Op op) { try { return d == 0 ? op.at(k) : rethrow(d - 1, k, op) + 1; } catch (RuntimeException e) { count++; throw e; } }
    static int replace(int d, int k, Op op) { try { return d == 0 ? op.at(k) : replace(d - 1, k, op) + 1; } catch (RuntimeException e) { if (d == 2) throw new IllegalStateException("replaced " + (IMPLICIT.contains(e.getClass()) ? "" : e.getMessage()), e); throw e; } }
    static synchronized int sync(int d, int k, Op op) { return d == 0 ? op.at(k) : sync(d - 1, k, op) + 1; }
    static int block(int d, int k, Op op) { synchronized (lock) { return d == 0 ? op.at(k) : block(d - 1, k, op) + 1; } }
    static long wide(int d, long a, double b, int k, Op op) { long x = a * 3; double y = b / 2; try { return d == 0 ? op.at(k) : wide(d - 1, a + 1, b + 1, k, op) + x; } catch (Mine e) { return x + (long) y + d; } }
    static int loop(int n, int k, Op op) { int s = 0; for (int i = 0; i < n; i++) { try { s += op.at(k + i); } catch (ArithmeticException | IndexOutOfBoundsException e) { s += 100; continue; } catch (Mine e) { s += e.n; if (i == 5) break; } finally { s++; } s += 7; } return s; }
    static int nested(int k, Op op) { int s = 0; try { try { s += op.at(k); } catch (NullPointerException e) { s += 10; op.at(k); s += 1000; } finally { s += 3; try { s += op.at(k); } catch (RuntimeException e) { s += 5; } } } catch (RuntimeException e) { s += 50 + e.getClass().getName().length(); } return s; }
    static int viaNative(int k, Op op) { Integer[] a = {3, 1, 2}; Arrays.sort(a, (x, y) -> { op.at(k); return x - y; }); return a[0]; }
    static int viaReflection(int k, Op op) { try { return (Integer) Op.class.getMethod("at", int.class).invoke(op, k); } catch (java.lang.reflect.InvocationTargetException e) { throw (RuntimeException) e.getCause(); } catch (ReflectiveOperationException e) { throw new Error(e); } }
    static int viaStream(int k, Op op) { return java.util.stream.IntStream.range(0, 3).map(i -> op.at(k)).sum(); }
    static int viaInit(int k) { return Bad.V; }
    static class Bad { static final int V; static { if (true) throw new Mine(77); V = 1; } }
    static int checked(int k, Op op) throws Checked { try { return op.at(k); } catch (Mine e) { throw new Checked("checked " + k, e); } }

    // HotSpot drops the message and stack trace of these when hot code throws them often
    static final Set<Class<?>> IMPLICIT = Set.of(NullPointerException.class, ArithmeticException.class, ArrayIndexOutOfBoundsException.class, ClassCastException.class, ArrayStoreException.class);

    static String trace(Throwable e) { if (IMPLICIT.contains(e.getClass())) return e.getClass().getName(); StringBuilder b = new StringBuilder(e.toString()); int n = 0; for (StackTraceElement f : e.getStackTrace()) if (n++ < 14 && !f.getMethodName().contains("lambda$main")) b.append("\n    ").append(f); if (e.getCause() != null) b.append("\n  by ").append(IMPLICIT.contains(e.getCause().getClass()) ? e.getCause().getClass() : e.getCause()); return b.toString(); }

    static void run(String what, IntUnaryOperator f) {
        String last = null; int same = 0;
        // often enough to compile
        for (int k = 0; k < 400; k++) {
            count = 0; String r;
            try { r = "= " + f.applyAsInt(k) + " " + count; } catch (Throwable e) { r = (k == 0 || k == 399 ? trace(e) : e.getClass().getName()) + " " + count; }
            if (k == 0 || k == 399) System.out.println(what + " [" + k + "] " + r);
            else if (!r.equals(last)) { if (same++ < 12) System.out.println(what + " [" + k + "] " + r); last = r; }
        }
    }

    public static void main(String[] args) throws Exception {
        Map<String, Op> ops = new LinkedHashMap<>();
        ops.put("none", k -> k % 7); ops.put("new", k -> { throw new Mine(4); }); ops.put("shared", k -> { throw SHARED; }); ops.put("some", k -> { if (k % 5 == 2) throw new Mine(k % 3); return 1; });
        ops.put("div", k -> k / zero); ops.put("npe", k -> { String s = zero == 0 ? null : "x"; return s.length(); }); ops.put("index", k -> small[k % 2 + 3]); ops.put("cast", k -> ((Integer) text).intValue()); ops.put("store", k -> { Object[] a = new String[1]; a[0] = k; return 1; });
        ops.put("negative", k -> new int[-1 - zero].length); ops.put("null", k -> { RuntimeException e = zero == 0 ? null : SHARED; throw e; }); ops.put("native", k -> { System.arraycopy(small, 0, small, 2, 2); return 1; }); ops.put("parse", k -> Integer.parseInt("x" + zero)); ops.put("list", k -> List.of(1).get(k % 2 + 1)); ops.put("monitor", k -> { try { lock.notify(); return 0; } catch (IllegalMonitorStateException e) { throw new Mine(9); } });
        ops.forEach((n, op) -> {
            run(n + " direct", k -> op.at(k)); run(n + " down", k -> down(6, k, op)); run(n + " finally", k -> fin(5, k, op)); run(n + " finally returns", k -> finReturns(5, k, op)); run(n + " rethrow", k -> rethrow(5, k, op)); run(n + " replace", k -> replace(4, k, op)); run(n + " sync", k -> sync(4, k, op)); run(n + " block", k -> block(4, k, op));
            System.out.println("unlocked " + !Thread.holdsLock(lock) + " " + !Thread.holdsLock(ExceptionPaths.class));
            run(n + " wide", k -> (int) wide(4, 5, 2.5, k, op)); run(n + " loop", k -> loop(9, k, op)); run(n + " nested", k -> nested(k, op)); run(n + " sort", k -> viaNative(k, op)); run(n + " reflection", k -> viaReflection(k, op)); run(n + " stream", k -> viaStream(k, op));
            run(n + " checked", k -> { try { return checked(k, op); } catch (Checked e) { return e.getMessage().length() + ((Mine) e.getCause()).n; } });
        });
        run("init", k -> viaInit(k));
        run("overflow", k -> { try { return forever(k); } catch (StackOverflowError e) { return 1; } });
        // implicit exceptions on every frame up to the end of the stack
        run("edge", k -> { if (k > 2) return 1; try { return edge(null); } catch (StackOverflowError e) { return 1; } });
        // an exception that no frame of a thread catches, after its frames compiled
        Thread t = new Thread(() -> { for (int k = 0; k < 3000; k++) try { fin(3, k, ops.get("shared")); } catch (Mine e) { count++; } fin(3, 0, x -> { throw new Mine(55); }); });
        t.setUncaughtExceptionHandler((x, e) -> System.out.println("uncaught " + trace(e)));
        t.start(); t.join();
        // two threads unwinding at once
        int[] sums = new int[2]; Thread[] two = new Thread[2];
        for (int i = 0; i < 2; i++) { int id = i; two[i] = new Thread(() -> { for (int k = 0; k < 20000; k++) try { sync(k % 5, k, x -> { throw new Quiet(id + 1); }); } catch (Mine e) { sums[id] += e.n; } }); two[i].start(); }
        for (Thread x : two) x.join();
        System.out.println(Arrays.toString(sums));
    }
    static int edge(String s) { int n = 0; try { n = s.length(); } catch (NullPointerException e) { n++; } try { n += small[3 + n]; } catch (ArrayIndexOutOfBoundsException e) { n++; } return edge(s) + n; }
    static int forever(int k) { return forever(k + 1) + 1; }
}
