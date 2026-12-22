import java.lang.invoke.MethodHandles;
import java.lang.invoke.VarHandle;
import java.lang.reflect.*;
import java.util.*;

// Methods, constructors and fields through reflection: each kind of member and
// type, called once and often, with arguments that fit, widen or do not fit.
public class ReflectCalls {
    public interface Shape { double area(int scale); default String label(String s) { return s + " " + area(2); } static int sides(long n) { return (int) n; } }
    public static abstract class Base implements Shape { protected int seen; public abstract Object self(); public String toString() { return "Base"; } }
    public static class Square extends Base {
        public double side; public final int id; public static final String KIND = "square"; public static int made;
        public Square() { this(1, 0); }
        public Square(double side, int id) { this.side = side; this.id = id; made++; }
        private Square(String s) { this(Double.parseDouble(s), -1); }
        public Square(byte b, short s, char c, long l, float f, boolean z, Object... rest) { this(b + s + c + l + f + (z ? 1 : 0), rest.length); }
        public double area(int scale) { return side * side * scale; }
        public Object self() { return this; }
        public String toString() { return "Square " + side + " " + id; }
    }
    public static class Members {
        public boolean z = true; public byte b = 1; public short s = 2; public char c = 'c'; public int i = 4; public long l = 5L << 40; public float f = 6.5f; public double d = 7.25; public String t = "t"; public int[] a = {1, 2}; public volatile Object o;
        public static boolean sz; public static byte sb; public static short ss; public static char sc; public static int si; public static long sl; public static float sf; public static double sd; public static String st; public static List<String> so;
        public final int fin = 9; public static final long SFIN = 10;
        public boolean z(boolean x) { return !x; } public byte b(byte x) { return (byte) (x + 1); } public short s(short x) { return (short) (x + 1); } public char c(char x) { return (char) (x + 1); }
        public int i(int x) { return x + 1; } public long l(long x) { return x + 1; } public float f(float x) { return x + 1; } public double d(double x) { return x + 1; }
        public void v() { i++; } public static void sv(String x) { st = x; } public String mix(int a, long b, Object c, double d, String e) { return a + " " + b + " " + c + " " + d + " " + e; }
        public static long smix(long a, double b, int c) { return a + (long) b + c; } public int[] arr(int[] x) { return x; } public synchronized int sync(int x) { return x * 2; }
        public Object fail(String how) throws Exception {
            switch (how) {
                case "cce": Object o = "s"; return (Integer) o;
                case "npe": Object n = null; return n.toString();
                case "iae": throw new IllegalArgumentException("mine");
                case "checked": throw new Exception("checked");
                default: throw new StackOverflowError("err");
            }
        }
        private int hidden(int x) { return x * 3; }
        static { System.out.println("Members starts"); }
    }
    static class Broken { static { if (true) throw new IllegalStateException("broken"); } public static void run() {} public static int x; public Broken() {} }

    // reads and calls its own members before it has set them
    static class Slow {
        public static int v; public final int made;
        static final java.util.concurrent.CountDownLatch STARTED = Gate.STARTED;
        static {
            try {
                System.out.println("inside " + Gate.FIELD.get(null) + " " + Gate.GET.invoke(null) + " " + ((Slow) Gate.NEW.newInstance()).made);
                STARTED.countDown();
                Thread.sleep(100);
            } catch (Exception e) {
                throw new AssertionError(e);
            }
            v = 5;
        }
        public Slow() { made = v; }
        public static int get() { return v; }
    }
    static class Gate {
        static final java.util.concurrent.CountDownLatch STARTED = new java.util.concurrent.CountDownLatch(1);
        static Field FIELD; static Method GET; static Constructor<?> NEW;
    }

    static int calls;

    static void show(String what, java.util.concurrent.Callable<Object> c) { show(what, 40, c); }

    static void show(String what, int times, java.util.concurrent.Callable<Object> c) {
        for (int k = 0; k < times; k++) {
            String line;
            try {
                Object r = c.call();
                line = r instanceof int[] a ? Arrays.toString(a) : r + (r == null ? "" : " " + r.getClass().getName());
            } catch (Throwable e) {
                StringBuilder b = new StringBuilder(e.toString());
                for (Throwable x = e.getCause(); x != null; x = x.getCause()) b.append(" / ").append(x);
                Throwable last = e.getCause() == null ? e : e.getCause();
                if (k == 0 || k == times - 1) for (StackTraceElement f : last.getStackTrace()) { if (f.getMethodName().contains("lambda")) break; b.append("\n    ").append(f); }
                line = b.toString();
            }
            if (k == 0 || k == times - 1) System.out.println(what + ": " + line);
            calls++;
        }
    }

    static Object[] values() { return new Object[] {true, (byte) 3, (short) 300, 'x', 70000, 1L << 33, 1.5f, 2.5, "str", null, new int[] {7}, List.of("q")}; }

    public static void main(String[] args) throws Exception {
        Class<?> mc = Class.forName("ReflectCalls$Members", false, ReflectCalls.class.getClassLoader());
        Method v = mc.getMethod("sv", String.class);
        System.out.println("found");
        v.invoke(null, "first");
        Members o = new Members();
        // one method per type, with every kind of value
        for (String n : "z b s c i l f d arr".split(" ")) {
            Method m = Arrays.stream(Members.class.getMethods()).filter(x -> x.getName().equals(n)).findFirst().get();
            for (Object x : values()) show(n + " " + (x == null ? null : x.getClass().getSimpleName()), () -> m.invoke(o, x));
        }
        Method toFloat = Members.class.getMethod("f", float.class);
        // halfway between two floats once it is rounded to a double
        show("long to float", () -> toFloat.invoke(o, 4611686293305294849L));
        show("v", () -> Members.class.getMethod("v").invoke(o));
        Method mix = Members.class.getMethod("mix", int.class, long.class, Object.class, double.class, String.class);
        show("mix", () -> mix.invoke(o, 1, 2L, List.of(), 3.0, "e"));
        show("mix widens", () -> mix.invoke(o, 'a', 2, null, 3f, null));
        show("mix wrong", () -> mix.invoke(o, 1, 2L, List.of(), 3.0, 5));
        show("mix count", () -> mix.invoke(o, 1, 2L));
        show("smix", () -> Members.class.getMethod("smix", long.class, double.class, int.class).invoke(null, 1L << 40, 2.5, 3));
        show("sync", () -> Members.class.getMethod("sync", int.class).invoke(o, 21));
        Method hidden = Members.class.getDeclaredMethod("hidden", int.class);
        show("hidden", () -> hidden.invoke(o, 5));
        hidden.setAccessible(true);
        show("hidden", () -> hidden.invoke(o, 5));
        Method fail = Members.class.getMethod("fail", String.class);
        for (String how : "cce npe iae checked error".split(" ")) show("fail " + how, () -> fail.invoke(o, how));
        show("null receiver", () -> fail.invoke(null, "x"));
        show("wrong receiver", () -> fail.invoke("x", "x"));

        // virtual, abstract, interface and Object methods
        Square sq = new Square(3, 1);
        Method area = Shape.class.getMethod("area", int.class), label = Shape.class.getMethod("label", String.class), self = Base.class.getMethod("self"), str = Object.class.getMethod("toString");
        Shape lambda = x -> x / 2.0;
        show("area", () -> area.invoke(sq, 2));
        show("area lambda", () -> area.invoke(lambda, 3));
        show("label", () -> label.invoke(sq, "L"));
        show("label lambda", () -> label.invoke(lambda, "L"));
        show("sides", () -> Shape.class.getMethod("sides", long.class).invoke(null, 4L));
        show("self", () -> self.invoke(sq));
        Object[] many = {sq, "s", 5, List.of(1), Shape.class, sq.self()};
        int[] turn = {0};
        show("toString", () -> str.invoke(many[turn[0]++ % many.length]));
        show("clone", () -> Object.class.getDeclaredMethod("clone").invoke(new int[1]));
        show("native", () -> Object.class.getMethod("hashCode").invoke(sq).equals(System.identityHashCode(sq)));
        show("static native", () -> System.class.getMethod("arraycopy", Object.class, int.class, Object.class, int.class, int.class).invoke(null, new int[2], 0, new int[2], 0, 3));

        // constructors
        Constructor<Square> two = Square.class.getConstructor(double.class, int.class), rest = Square.class.getConstructor(byte.class, short.class, char.class, long.class, float.class, boolean.class, Object[].class);
        show("new", () -> Square.class.getConstructor().newInstance());
        show("new two", () -> two.newInstance(4.5, 2));
        show("new widens", () -> two.newInstance(4, (byte) 2));
        show("new wrong", () -> two.newInstance("4", 2));
        show("new null", () -> two.newInstance(4.0, null));
        show("new count", () -> two.newInstance());
        show("new rest", () -> rest.newInstance((byte) 1, (short) 2, 'c', 4L, 5f, true, new Object[] {1, 2}));
        Constructor<Square> priv = Square.class.getDeclaredConstructor(String.class);
        priv.setAccessible(true);
        show("new private", () -> priv.newInstance("2.5"));
        show("new throws", () -> priv.newInstance("no"));
        show("new abstract", () -> Base.class.getConstructor().newInstance());
        java.lang.invoke.MethodHandle base = MethodHandles.lookup().findConstructor(Base.class, java.lang.invoke.MethodType.methodType(void.class));
        show("handle abstract", () -> { try { return base.invoke(); } catch (Throwable e) { throw (Exception) e; } });
        show("new string", () -> String.class.getConstructor(char[].class).newInstance((Object) new char[] {'o', 'k'}));
        System.out.println(Square.made);

        // fields, each read and written as each type
        // first, since HotSpot drops the stack trace of an exception that hot code throws often
        show("get null", 2, () -> Members.class.getField("i").get(null));
        for (Field f : Members.class.getFields()) {
            show("get " + f.getName(), () -> f.get(o));
            show("getInt " + f.getName(), () -> f.getInt(o));
            show("getDouble " + f.getName(), () -> f.getDouble(o));
            show("getBoolean " + f.getName(), () -> f.getBoolean(o));
            for (Object x : values()) show("set " + f.getName() + " " + (x == null ? null : x.getClass().getSimpleName()), () -> { f.set(o, x); return f.get(o); });
            show("setByte " + f.getName(), () -> { f.setByte(o, (byte) 11); return f.get(o); });
            show("setLong " + f.getName(), () -> { f.setLong(o, 12); return f.get(o); });
            show("setChar " + f.getName(), () -> { f.setChar(o, 'z'); return f.get(o); });
            show("get wrong " + f.getName(), () -> f.get("x"));
            show("set wrong " + f.getName(), () -> { f.set("x", f.get(o)); return "set"; });
        }
        Field fin = Members.class.getField("fin"), seen = Base.class.getDeclaredField("seen");
        fin.setAccessible(true);
        show("set final", () -> { fin.set(o, 77); return fin.get(o); });
        show("inherited", () -> { seen.setInt(sq, seen.getInt(sq) + 1); return seen.get(sq); });

        // other threads wait for a class that is being initialized
        Class<?> slow = Class.forName("ReflectCalls$Slow", false, ReflectCalls.class.getClassLoader());
        Gate.FIELD = slow.getField("v"); Gate.GET = slow.getMethod("get"); Gate.NEW = slow.getConstructor();
        Thread init = new Thread(() -> { try { Class.forName("ReflectCalls$Slow"); } catch (ClassNotFoundException e) { throw new AssertionError(e); } });
        init.start();
        Gate.STARTED.await();
        Object[] seen3 = new Object[3];
        Thread[] readers = {new Thread(() -> { try { seen3[0] = Gate.FIELD.get(null); } catch (Exception e) { seen3[0] = e; } }), new Thread(() -> { try { seen3[1] = Gate.GET.invoke(null); } catch (Exception e) { seen3[1] = e; } }), new Thread(() -> { try { seen3[2] = ((Slow) Gate.NEW.newInstance()).made; } catch (Exception e) { seen3[2] = e; } })};
        for (Thread r : readers) r.start();
        for (Thread r : readers) r.join();
        System.out.println("waited " + Arrays.toString(seen3));

        // a class whose initializer fails
        show("broken method", () -> Broken.class.getMethod("run").invoke(null));
        show("broken field", () -> Broken.class.getField("x").get(null));
        show("broken new", () -> Broken.class.getConstructor().newInstance());

        // VarHandle results the caller drops
        VarHandle vh = MethodHandles.lookup().findVarHandle(Members.class, "i", int.class);
        for (int k = 0; k < 20000; k++) { vh.getAndAdd(o, 2); vh.getAndSet(o, (int) vh.get(o) + 1); if (k % 5000 == 0) vh.compareAndSet(o, 1, 2); }
        System.out.println(o.i);
        // often enough to compile, with calls that do not fit in between
        long sum = 0;
        Method inc = Members.class.getMethod("l", long.class);
        Field l = Members.class.getField("l");
        for (int k = 0; k < 30000; k++) {
            sum += (Long) inc.invoke(o, k % 1000 == 7 ? (Object) k : (Object) (long) k);
            l.setLong(o, sum);
            sum += l.getLong(o) & 7;
            sum += ((Square) two.newInstance((double) k, k)).id;
            if (k % 10000 == 9) try { inc.invoke(o, "x"); } catch (IllegalArgumentException e) { sum += e.getMessage().length(); }
        }
        System.out.println(sum + " " + calls);
    }
}
