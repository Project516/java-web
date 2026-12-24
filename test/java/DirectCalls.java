// Compiled methods calling compiled methods that fail in ways the callee does
// not handle itself: natives that throw, exceptions the VM does not construct
// in place, contended and recursive synchronized methods, redefinition-free
// stack walks and locked monitors.
import java.lang.management.*;
import java.util.*;

public class DirectCalls {
    static int noise;
    static void pad(int x) {
        noise += x * 3 + (x >>> 2) - (x ^ 5) + (x | 9) + (x & 0x77) + x % 13 + x / 7 + (x << 3) - (x >> 1);
    }

    static void copy(Object[] a, Object[] b, int n) { pad(n); pad(n + 1); System.arraycopy(a, 0, b, 0, n); }

    static String copies(int n) {
        Object[] a = new Object[4], b = new Object[4];
        try {
            copy(a, b, n);
            return "ok";
        } catch (IndexOutOfBoundsException e) {
            return e.getClass().getSimpleName() + trace(e);
        }
    }

    static int[] huge(int n) { pad(n); pad(2); return new int[n]; }

    static String oom(int n) {
        try {
            return "len " + huge(n).length;
        } catch (OutOfMemoryError e) {
            return "oom " + trace(e);
        }
    }

    static String trace(Throwable e) {
        StringBuilder sb = new StringBuilder();
        for (StackTraceElement s : e.getStackTrace()) sb.append(' ').append(s.getMethodName()).append(':').append(s.getLineNumber());
        return sb.toString();
    }

    static synchronized int down(int n) {
        pad(n);
        if (n > 0) return down(n - 1) + 1;
        return held().size();
    }

    synchronized int instance(int n) {
        pad(n);
        return n > 0 ? instance(n - 1) + 1 : (Thread.holdsLock(this) ? 100 : -1);
    }

    static synchronized void failing(int n) {
        pad(n);
        if (n == 0) throw new IllegalStateException("failing");
        failing(n - 1);
    }

    static List<String> held() {
        ThreadInfo info = ManagementFactory.getThreadMXBean().getThreadInfo(new long[] {Thread.currentThread().threadId()}, true, false)[0];
        List<String> out = new ArrayList<>();
        StackTraceElement[] st = info.getStackTrace();
        for (MonitorInfo m : info.getLockedMonitors()) out.add(m.getLockedStackFrame().getMethodName() + "@" + m.getLockedStackDepth());
        return out;
    }

    static int walk(int n) {
        pad(n);
        if (n > 0) return walk(n - 1);
        long c = StackWalker.getInstance().walk(s -> s.filter(f -> f.getMethodName().equals("walk")).count());
        return (int) c;
    }

    static String where(int n) {
        pad(n);
        if (n > 0) return where(n - 1);
        return trace(new Throwable());
    }

    static final Object LOCK = new Object();
    static int shared;
    synchronized static void slowAdd() { pad(1); int v = shared; Thread.yield(); shared = v + 1; }
    static void addMany(int n) { for (int i = 0; i < n; i++) { slowAdd(); pad(i); } }

    public static void main(String[] args) throws Exception {
        DirectCalls self = new DirectCalls();
        String last = "";
        for (int i = 0; i < 3000; i++) {
            String s = copies(i % 100 == 99 ? 9 : 2) + "|" + down(3) + "|" + self.instance(3) + "|" + walk(5) + "|" + where(3);
            try { failing(3); } catch (IllegalStateException e) { s += "|" + trace(e); }
            if (!s.equals(last) && i % 100 >= 98) System.out.println(s);
            last = s;
        }
        for (int i = 0; i < 3000; i++) oom(10);
        System.out.println(oom(Integer.MAX_VALUE));
        System.out.println(held());
        System.out.println(Thread.holdsLock(DirectCalls.class) + " " + Thread.holdsLock(self));
        Thread a = new Thread(() -> addMany(3000)), b = new Thread(() -> addMany(3000));
        a.start(); b.start(); a.join(); b.join();
        System.out.println(shared);
        Thread v = Thread.ofVirtual().start(() -> { for (int i = 0; i < 2000; i++) { slowAdd(); walk(3); } });
        Thread w = Thread.ofVirtual().start(() -> { for (int i = 0; i < 2000; i++) { slowAdd(); where(2); } });
        v.join(); w.join();
        System.out.println(shared);
    }
}
