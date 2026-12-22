import java.lang.invoke.*;
import java.util.*;
import static java.lang.invoke.MethodType.methodType;

// Method handles of every kind and combinator over every basic type, each
// called enough to be customized, with the exceptions they throw.
public class MethodHandleForms {
    static final MethodHandles.Lookup L = MethodHandles.lookup();
    static final Class<?>[] TYPES = {boolean.class, byte.class, short.class, char.class, int.class, long.class, float.class, double.class, String.class, Object.class, List.class, int[].class, MethodHandleForms.class};
    static final Object[] VALUES = {true, (byte) -3, (short) 300, 'x', -70000, 1L << 40, 1.5f, -2.25, "str", 'o', List.of(1), new int[] {5}, null};
    boolean z; byte b; short s; char c; int i; long l; float f; double d; String t; volatile long vl; static int si; static volatile String st; final int fin = 6;
    public interface Greeter { String greet(String a); default String twice(String a) { return greet(greet(a)); } static String st(String a) { return "st " + a; } }
    static class Hello implements Greeter { final String how; Hello(String how) { this.how = how; } public String greet(String a) { return how + a; } private int secret(int x) { return x + 1; } public String toString() { return "Hello " + how; } }
    static class Sub extends Hello { Sub() { super("sub "); } public String greet(String a) { return "over " + a; } MethodHandle sup() throws Throwable { return MethodHandles.lookup().findSpecial(Hello.class, "greet", methodType(String.class, String.class), Sub.class); } }
    static String all(boolean z, byte b, short s, char c, int i, long l, float f, double d, String t, Object o) { return z + " " + b + " " + s + " " + (int) c + " " + i + " " + l + " " + f + " " + d + " " + t + " " + o; }
    static int inc(int x) { return x + 1; } static long wide(long a, int b, double c) { return a + b + (long) c; } static boolean even(int x) { return (x & 1) == 0; } static void nothing() { si++; }
    static int boom(int x) { if (x > 1) throw new IllegalStateException("boom " + x); return x; } static int caught(IllegalStateException e, int x) { return -x; } static int cleanup(Throwable e, int r, int x) { return e == null ? r * 10 : -1; }
    static void voidCleanup(Throwable e, int x) { si += e == null ? x : 1000; } static void voidBody(int x) { if (x == 3) throw new IllegalArgumentException("three"); } static String join(Object... a) { return Arrays.toString(a); }
    static String str(Object o) { if (o != null && o.getClass().isArray()) return o instanceof int[] a ? Arrays.toString(a) : o.getClass().getName() + java.lang.reflect.Array.getLength(o); return String.valueOf(o) + (o == null ? "" : " " + o.getClass().getSimpleName()); }

    static void run(String what, MethodHandle h, Object... args) {
        String last = null;
        for (int k = 0; k < 140; k++) {
            String r;
            try { r = str(h.invokeWithArguments(args)); } catch (Throwable e) { r = "threw " + e.getClass().getName() + (e instanceof ClassCastException ? "" : ": " + e.getMessage()); }
            if (!r.equals(last)) System.out.println(what + " " + h.type() + " [" + k + "] = " + r);
            last = r;
            // HotSpot drops the message of an exception that hot code throws often
            if (r.startsWith("threw") && k == 1) break;
        }
    }
    // the same through a call site with its own type
    static void exact(MethodHandle h) throws Throwable { int s = 0; for (int k = 0; k < 300; k++) s += (int) h.invokeExact(k); System.out.println("exact " + s); }
    static void generic(MethodHandle h) throws Throwable { long s = 0; for (short k = 0; k < 300; k++) s += (long) h.invoke(k); Object o = h.invoke((Integer) 5); System.out.println("generic " + s + " " + o + " " + o.getClass().getSimpleName()); }

    public static void main(String[] a) throws Throwable {
        MethodHandle inc = L.findStatic(MethodHandleForms.class, "inc", methodType(int.class, int.class)), all = L.unreflect(Arrays.stream(MethodHandleForms.class.getDeclaredMethods()).filter(m -> m.getName().equals("all")).findFirst().get());
        MethodHandle wide = L.findStatic(MethodHandleForms.class, "wide", methodType(long.class, long.class, int.class, double.class)), even = L.findStatic(MethodHandleForms.class, "even", methodType(boolean.class, int.class));
        Object[] ten = {true, (byte) 1, (short) 2, 'c', 4, 5L, 6f, 7d, "t", List.of()};
        exact(inc); generic(inc); run("all", all, ten);
        // direct handles
        MethodHandle greet = L.findVirtual(Greeter.class, "greet", methodType(String.class, String.class));
        run("interface", greet, new Hello("hi "), "x"); run("interface", greet, (Greeter) x -> "lambda " + x, "x"); run("interface null", greet, null, "x"); run("interface wrong", greet, "s", "x");
        run("virtual", L.findVirtual(Hello.class, "greet", methodType(String.class, String.class)), new Sub(), "y"); run("default", L.findVirtual(Greeter.class, "twice", methodType(String.class, String.class)), new Sub(), "y");
        run("static interface", L.findStatic(Greeter.class, "st", methodType(String.class, String.class)), "z"); run("special", new Sub().sup(), new Sub(), "w"); run("private", L.findVirtual(Hello.class, "secret", methodType(int.class, int.class)), new Hello(""), 4);
        run("constructor", L.findConstructor(Hello.class, methodType(void.class, String.class)), "made"); run("list", L.findConstructor(ArrayList.class, methodType(void.class, Collection.class)), List.of(1, 2)); run("void", L.findStatic(MethodHandleForms.class, "nothing", methodType(void.class)));
        run("concat", L.findVirtual(String.class, "concat", methodType(String.class, String.class)), "a", "b"); run("clone", L.findVirtual(int[].class, "clone", methodType(Object.class)), new int[] {1, 2}); run("bound", greet.bindTo(new Hello("b ")), "x");
        // fields
        MethodHandleForms o = new MethodHandleForms();
        Object[] vals = {true, (byte) 7, (short) 8, 'q', 9, 10L, 11f, 12d, "text"}; String[] names = {"z", "b", "s", "c", "i", "l", "f", "d", "t"};
        for (int k = 0; k < names.length; k++) {
            MethodHandle g = L.findGetter(MethodHandleForms.class, names[k], TYPES[k]), p = L.findSetter(MethodHandleForms.class, names[k], TYPES[k]);
            run("get " + names[k], g, o); run("set " + names[k], p, o, vals[k]); run("get " + names[k], g, o); run("get null " + names[k], g, (Object) null); run("set wrong " + names[k], p, o, new Object());
            VarHandle v = L.findVarHandle(MethodHandleForms.class, names[k], TYPES[k]);
            run("vh get " + names[k], v.toMethodHandle(VarHandle.AccessMode.GET_VOLATILE), o); if (k > 0 && k < 8) run("vh add " + names[k], v.toMethodHandle(VarHandle.AccessMode.GET_AND_ADD), new MethodHandleForms(), vals[k]);
        }
        // compare and set by the bits of a number
        for (Class<?> c : new Class<?>[] {float.class, double.class}) {
            boolean fl = c == float.class; MethodHandleForms p = new MethodHandleForms(); Object arr = fl ? new float[2] : new double[2]; Object[] nums = fl ? new Object[] {0f, -0f, Float.NaN, 2.5f} : new Object[] {0d, -0d, Double.NaN, 2.5d};
            VarHandle vf = L.findVarHandle(MethodHandleForms.class, fl ? "f" : "d", c), va = MethodHandles.arrayElementVarHandle(arr.getClass());
            for (VarHandle.AccessMode m : VarHandle.AccessMode.values()) for (Object x : nums) for (Object y : nums) {
                if (!vf.isAccessModeSupported(m) || m.name().contains("OPAQUE")) continue;
                MethodHandle hf = vf.toMethodHandle(m), ha = va.toMethodHandle(m); int n = hf.type().parameterCount() - 1; Object[] v = n == 0 ? new Object[0] : n == 1 ? new Object[] {x} : new Object[] {x, y};
                Object[] af = new Object[n + 1], aa = new Object[n + 2]; af[0] = p; aa[0] = arr; aa[1] = 1; System.arraycopy(v, 0, af, 1, n); System.arraycopy(v, 0, aa, 2, n);
                System.out.println(m + " " + Arrays.toString(v) + " " + hf.invokeWithArguments(af) + " " + ha.invokeWithArguments(aa) + " " + p.f + " " + p.d + " " + (fl ? Arrays.toString((float[]) arr) : Arrays.toString((double[]) arr)));
            }
        }
        run("volatile", L.findSetter(MethodHandleForms.class, "vl", long.class), o, 77L); run("volatile", L.findGetter(MethodHandleForms.class, "vl", long.class), o); run("static set", L.findStaticSetter(MethodHandleForms.class, "st", String.class), "S"); run("static get", L.findStaticGetter(MethodHandleForms.class, "st", String.class)); run("final", L.findGetter(MethodHandleForms.class, "fin", int.class), o);
        // one handle per type: identity, constant, zero, arrays, conversions
        for (int k = 0; k < TYPES.length; k++) {
            Class<?> c = TYPES[k]; Object v = VALUES[k]; String n = c.getSimpleName() + " ";
            MethodHandle id = MethodHandles.identity(c);
            run(n + "identity", id, v); run(n + "constant", MethodHandles.constant(c, v)); run(n + "zero", MethodHandles.zero(c)); run(n + "empty", MethodHandles.empty(methodType(c, int.class, c)), 1, v); run(n + "drop", MethodHandles.dropArguments(id, 0, long.class, String.class), 1L, "d", v);
            run(n + "insert", MethodHandles.insertArguments(MethodHandles.dropArguments(id, 1, double.class), 0, v), 2.0); run(n + "null", id, (Object) null);
            Object arr = java.lang.reflect.Array.newInstance(c, 3); Class<?> ac = arr.getClass();
            run(n + "aset", MethodHandles.arrayElementSetter(ac), arr, 1, v); run(n + "aget", MethodHandles.arrayElementGetter(ac), arr, 1); run(n + "alen", MethodHandles.arrayLength(ac), arr); run(n + "anew", MethodHandles.arrayConstructor(ac), 0); run(n + "abounds", MethodHandles.arrayElementGetter(ac), arr, 3); run(n + "anull", MethodHandles.arrayElementGetter(ac), null, 0);
            run(n + "vh array", MethodHandles.arrayElementVarHandle(ac).toMethodHandle(VarHandle.AccessMode.GET_AND_SET), arr, 2, v);
            MethodHandle asObj = id.asType(methodType(Object.class, Object.class)); run(n + "asObject", asObj, v); run(n + "asObject wrong", asObj, new StringBuilder("sb")); run(n + "asObject null", asObj, (Object) null);
            for (int j = 0; j < TYPES.length; j++) {
                Class<?> to = TYPES[j];
                try { run(n + "as " + to.getSimpleName(), id.asType(methodType(to, c)), v); } catch (WrongMethodTypeException e) { System.out.println(n + "as " + to.getSimpleName() + " no"); }
                run(n + "cast " + to.getSimpleName(), MethodHandles.explicitCastArguments(id, methodType(to, c)), v);
            }
            run(n + "test", MethodHandles.guardWithTest(MethodHandles.dropArguments(even, 1, c), MethodHandles.dropArguments(id, 0, int.class), MethodHandles.dropArguments(MethodHandles.zero(c), 0, int.class, c)), 4, v);
            run(n + "test", MethodHandles.guardWithTest(MethodHandles.dropArguments(even, 1, c), MethodHandles.dropArguments(id, 0, int.class), MethodHandles.dropArguments(MethodHandles.zero(c), 0, int.class, c)), 5, v);
            MethodHandle thrower = MethodHandles.throwException(c, IllegalStateException.class);
            run(n + "throw", thrower, new IllegalStateException("t"));
            run(n + "catch", MethodHandles.catchException(MethodHandles.dropArguments(thrower, 1, c), IllegalStateException.class, MethodHandles.dropArguments(id, 0, Throwable.class, IllegalStateException.class).asType(methodType(c, IllegalStateException.class, IllegalStateException.class, c))), new IllegalStateException("t"), v);
            run(n + "finally", MethodHandles.tryFinally(id, MethodHandles.dropArguments(id, 0, Throwable.class)), v); run(n + "finally throws", MethodHandles.tryFinally(MethodHandles.dropArguments(thrower, 1, c), MethodHandles.dropArguments(id, 0, Throwable.class)), new IllegalStateException("f"), v);
        }
        // combinators
        run("filter", MethodHandles.filterArguments(wide, 1, inc), 1L, 2, 3d); run("filter 2", MethodHandles.filterArguments(all, 4, inc), ten); run("filterReturn", MethodHandles.filterReturnValue(inc, even), 3); run("fold", MethodHandles.foldArguments(MethodHandles.dropArguments(wide.asType(methodType(long.class, int.class, int.class, double.class)), 3, String.class), inc), 5, 2d, "s");
        run("permute", MethodHandles.permuteArguments(wide, methodType(long.class, double.class, int.class, long.class), 2, 1, 0), 1d, 2, 3L); run("permute dup", MethodHandles.permuteArguments(L.findStatic(Math.class, "max", methodType(int.class, int.class, int.class)), methodType(int.class, int.class), 0, 0), 8);
        MethodHandle join = L.findStatic(MethodHandleForms.class, "join", methodType(String.class, Object[].class));
        run("varargs", join, 1, "2", 3d); run("collect", join.asFixedArity().asCollector(Object[].class, 5), 1, 2, 3, 4, 5); run("collect long", MethodHandles.collectArguments(wide, 0, wide), 1L, 2, 3d, 4, 5d); run("spread", wide.asSpreader(Object[].class, 3), (Object) new Object[] {1L, 2, 3d}); run("spread wrong", wide.asSpreader(Object[].class, 3), (Object) new Object[] {1L, 2}); run("spread all", all.asSpreader(Object[].class, 10), (Object) ten); run("spread null", wide.asSpreader(Object[].class, 3), (Object) null);
        run("many", join.asFixedArity().asCollector(Object[].class, 40), new Object[40]); run("exactInvoker", MethodHandles.exactInvoker(inc.type()), inc, 6); run("invoker", MethodHandles.invoker(methodType(Object.class, short.class)), inc, (short) 7); run("spreadInvoker", MethodHandles.spreadInvoker(wide.type(), 1), wide, 1L, new Object[] {2, 3d});
        MethodHandle boom = L.findStatic(MethodHandleForms.class, "boom", methodType(int.class, int.class));
        MethodHandle guarded = MethodHandles.catchException(boom, IllegalStateException.class, L.findStatic(MethodHandleForms.class, "caught", methodType(int.class, IllegalStateException.class, int.class))), fin = MethodHandles.tryFinally(boom, L.findStatic(MethodHandleForms.class, "cleanup", methodType(int.class, Throwable.class, int.class, int.class))), vfin = MethodHandles.tryFinally(L.findStatic(MethodHandleForms.class, "voidBody", methodType(void.class, int.class)), L.findStatic(MethodHandleForms.class, "voidCleanup", methodType(void.class, Throwable.class, int.class)));
        for (int x : new int[] {1, 2}) { run("catch", guarded, x); run("finally", fin, x); run("void finally", vfin, x + 1); }
        System.out.println(si);
        run("loop", MethodHandles.countedLoop(MethodHandles.constant(int.class, 5), MethodHandles.identity(int.class), MethodHandles.dropArguments(L.findStatic(Integer.class, "sum", methodType(int.class, int.class, int.class)), 2, int.class)), 100); run("switch", MethodHandles.tableSwitch(MethodHandles.dropArguments(MethodHandles.constant(String.class, "default"), 0, int.class), MethodHandles.dropArguments(MethodHandles.constant(String.class, "zero"), 0, int.class), MethodHandles.dropArguments(MethodHandles.constant(String.class, "one"), 0, int.class)), 1);
        // call sites, whose handles change
        MutableCallSite site = new MutableCallSite(inc); MethodHandle dyn = site.dynamicInvoker(); exact(dyn); site.setTarget(MethodHandles.filterReturnValue(inc, inc)); exact(dyn);
        SwitchPoint sp = new SwitchPoint(); MethodHandle sw = sp.guardWithTest(inc, boom); run("switchpoint", sw, 1); SwitchPoint.invalidateAll(new SwitchPoint[] {sp}); run("switchpoint", sw, 1);
        MethodHandle proxy = MethodHandleProxies.asInterfaceInstance(Greeter.class, greet.bindTo(new Hello("p "))) instanceof Greeter g ? L.findVirtual(Greeter.class, "greet", methodType(String.class, String.class)).bindTo(g) : null; run("proxy", proxy, "x");
        // the frames of a form do not show
        try { MethodHandles.filterReturnValue(MethodHandles.insertArguments(boom, 0, 9), inc).invoke(); } catch (IllegalStateException e) { for (StackTraceElement x : e.getStackTrace()) System.out.println(x); }
    }
}
