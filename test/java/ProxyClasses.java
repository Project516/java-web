import java.io.*;
import java.lang.annotation.*;
import java.lang.reflect.*;
import java.util.*;
import java.util.concurrent.Callable;

// Dynamic proxies: what their classes declare, every type of parameter and
// result, and the exceptions that pass, are wrapped or clash.
public class ProxyClasses {
    public interface Types {
        boolean z(boolean x); byte b(byte x); short s(short x); char c(char x); int i(int x); long l(long x); float f(float x); double d(double x); String t(String x); int[][] a(int[][] x); void v();
        Object many(long a, int b, double c, Object d, float e, String[] f, byte g); String va(String a, Object... rest); static int st() { return 1; } default String def(int n) { return "def " + n + t("x"); } <T extends Comparable<T>> List<T> gen(List<? extends T> x) throws IOException;
    }
    public interface Reads { Object get(String k) throws IOException, InterruptedException, IllegalStateException; Number num(); }
    public interface Opens { Object get(String k) throws FileNotFoundException, InterruptedException, ClassNotFoundException; Integer num(); }
    public interface Any { void any() throws Throwable; void none(); void sub() throws FileNotFoundException, IOException; }
    interface Hidden { int secret(int x); }
    public interface ClashA { int same(); } public interface ClashB { long same(); } public interface ClashC { String same(); } public interface ClashD { Integer same(); }
    @Retention(RetentionPolicy.RUNTIME) @interface Info { int n() default 4; String[] s() default {"a", "b"}; Class<?> c() default String.class; RetentionPolicy e() default RetentionPolicy.CLASS; Deprecated d() default @Deprecated(since = "1"); long l() default 1L << 40; char ch() default 'q'; double dd() default 1.5; }
    @Info(n = 7) static class One {} @Info static class Two {} @Info static class Three {}

    static String show(Object o) { return o instanceof Object[] a ? Arrays.deepToString(a) : String.valueOf(o); }

    static void attempt(String what, Callable<Object> c) {
        try { System.out.println(what + ": " + show(c.call())); } catch (Throwable e) {
            System.out.println(what + ": threw " + e + " / " + e.getCause());
            for (StackTraceElement f : e.getStackTrace()) if (!f.getClassName().contains("Lambda") && !f.getMethodName().contains("lambda")) { System.out.println("    " + f); if (f.getClassName().contains("Proxy")) break; }
        }
    }

    static void describe(Class<?> c) {
        System.out.println(c.getName() + " " + Modifier.toString(c.getModifiers()) + " " + c.getSuperclass() + " " + Arrays.toString(c.getInterfaces()) + " " + Proxy.isProxyClass(c) + " " + c.getPackageName() + " " + c.getModule().isNamed());
        for (Field f : c.getDeclaredFields()) System.out.println("  " + f);
        for (Constructor<?> k : c.getDeclaredConstructors()) System.out.println("  " + k);
        Arrays.stream(c.getDeclaredMethods()).map(Method::toString).sorted().forEach(m -> System.out.println("  " + m));
    }

    public static void main(String[] args) throws Throwable {
        ClassLoader loader = ProxyClasses.class.getClassLoader();
        InvocationHandler echo = (p, m, a) -> {
            if (m.getName().equals("hashCode")) return 5;
            if (m.getName().equals("equals")) return p == a[0];
            if (m.isDefault()) return InvocationHandler.invokeDefault(p, m, a);
            System.out.println("  -> " + m + " " + (a == null ? null : a.length + " " + Arrays.deepToString(a)));
            return a == null || a.length != 1 ? null : a[0];
        };
        Types t = (Types) Proxy.newProxyInstance(loader, new Class<?>[] {Types.class}, echo);
        describe(t.getClass());
        System.out.println(t.z(true) + " " + t.b((byte) -1) + " " + t.s((short) 2) + " " + t.c('c') + " " + t.i(4) + " " + t.l(5L << 40) + " " + t.f(6.5f) + " " + t.d(7.25) + " " + t.t("t") + " " + show(t.a(new int[][] {{1}})));
        t.v(); t.many(1, 2, 3, "d", 5, new String[] {"f"}, (byte) 7); System.out.println(t.va("a", 1, 2) + t.def(3) + t.gen(null) + t.hashCode() + t.equals(t) + t.equals("x"));
        attempt("toString", t::toString);
        InvocationHandler wrong = (p, m, a) -> m.getReturnType() == String.class ? (Object) 1 : m.getReturnType().isPrimitive() && m.getReturnType() != int.class ? null : "s";
        Types w = (Types) Proxy.newProxyInstance(loader, new Class<?>[] {Types.class}, wrong);
        attempt("null result", () -> w.l(1)); attempt("wrong primitive", () -> w.i(1)); attempt("wrong class", () -> w.t("x")); attempt("wrong array", () -> w.a(null));

        Object both = Proxy.newProxyInstance(loader, new Class<?>[] {Reads.class, Opens.class, Runnable.class}, (p, m, a) -> m.getName().equals("num") ? (Object) 9 : m.getDeclaringClass().getSimpleName());
        describe(both.getClass());
        System.out.println(((Reads) both).num() + " " + ((Opens) both).num() + " " + ((Reads) both).get("k") + " " + ((Opens) both).get("k") + " " + both);
        for (Throwable e : new Throwable[] {new IOException("io"), new FileNotFoundException("fnf"), new InterruptedException("int"), new IllegalStateException("ise"), new Error("err"), new ClassNotFoundException("cnf"), new Throwable("any"), new StackOverflowError("so")}) {
            InvocationHandler thrower = (p, m, a) -> { throw e; };
            Object x = Proxy.newProxyInstance(loader, new Class<?>[] {Reads.class, Opens.class, Any.class}, thrower);
            String n = e.getMessage();
            for (Callable<Object> c : List.<Callable<Object>>of(() -> ((Reads) x).get("k"), () -> ((Reads) x).num(), () -> { try { ((Any) x).any(); return 0; } catch (Exception | Error f) { throw f; } catch (Throwable f) { return "throwable " + f; } }, () -> { ((Any) x).none(); return 0; }, () -> { ((Any) x).sub(); return 0; })) {
                try { System.out.println(n + " " + c.call()); } catch (Throwable f) { System.out.println(n + " " + f + " / " + f.getCause()); }
            }
        }
        // packages, loaders and errors
        describe(Proxy.newProxyInstance(loader, new Class<?>[] {Hidden.class}, echo).getClass());
        System.out.println(((Hidden) Proxy.newProxyInstance(loader, new Class<?>[] {Hidden.class}, echo)).secret(3));
        System.out.println(Proxy.newProxyInstance(loader, new Class<?>[] {Types.class}, echo).getClass() == t.getClass());
        System.out.println(Proxy.getInvocationHandler(t) == echo);
        attempt("clash", () -> Proxy.newProxyInstance(loader, new Class<?>[] {ClashA.class, ClashB.class}, echo));
        attempt("clash 2", () -> Proxy.newProxyInstance(loader, new Class<?>[] {ClashC.class, ClashD.class}, echo));
        attempt("not an interface", () -> Proxy.newProxyInstance(loader, new Class<?>[] {String.class}, echo));
        attempt("twice", () -> Proxy.newProxyInstance(loader, new Class<?>[] {Runnable.class, Runnable.class}, echo));
        attempt("not visible", () -> Proxy.newProxyInstance(null, new Class<?>[] {Types.class}, echo));
        describe(Proxy.newProxyInstance(null, new Class<?>[] {Runnable.class, Comparable.class, List.class}, echo).getClass());
        Object empty = Proxy.newProxyInstance(loader, new Class<?>[0], echo);
        describe(empty.getClass()); System.out.println(empty.hashCode());

        Info one = One.class.getAnnotation(Info.class), two = Two.class.getAnnotation(Info.class);
        System.out.println(one + " " + two.equals(Three.class.getAnnotation(Info.class)) + " " + one.equals(two) + " " + (two.hashCode() == Three.class.getAnnotation(Info.class).hashCode()) + " " + one.annotationType() + " " + one.n() + two.n() + show(one.s()) + one.c() + one.e() + one.d().since() + one.l() + one.ch() + one.dd());
    }
}
