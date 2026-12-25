import java.io.*;
import java.lang.reflect.*;
import java.net.URI;
import java.util.*;
import javax.tools.*;

/** Keeps one drawing loaded: sets its fields, asks it for pictures, swaps it for a newly compiled one. */
public class Studio {
    private static Class<?> drawing = Drawing.class;
    private static Method draw = method(Drawing.class);

    private static Method method(Class<?> c) {
        try {
            Method m = c.getDeclaredMethod("draw", int.class, double.class);
            m.setAccessible(true);
            return m;
        } catch (NoSuchMethodException e) {
            return null;
        }
    }

    public static int[] draw(int size, double turn) throws Throwable {
        try {
            return (int[]) draw.invoke(null, size, turn);
        } catch (InvocationTargetException e) {
            throw e.getCause();
        }
    }

    public static boolean set(String name, double value) {
        try {
            Field f = drawing.getDeclaredField(name);
            f.setAccessible(true);
            if (f.getType() == int.class) f.setInt(null, (int) value); else f.setDouble(null, value);
            return true;
        } catch (ReflectiveOperationException | IllegalArgumentException e) {
            return false;
        }
    }

    /** Returns "ok" and the classes, one "name base64" per line, or javac's errors. */
    public static String compile(String source) throws Exception {
        JavaCompiler javac = ToolProvider.getSystemJavaCompiler();
        StringWriter log = new StringWriter();
        Map<String, ByteArrayOutputStream> classes = new TreeMap<>();
        JavaFileObject file = new SimpleJavaFileObject(URI.create("string:///Drawing.java"), JavaFileObject.Kind.SOURCE) {
            @Override public CharSequence getCharContent(boolean ignore) { return source; }
        };
        JavaFileManager memory = new ForwardingJavaFileManager<>(files(javac)) {
            @Override public JavaFileObject getJavaFileForOutput(Location l, String name, JavaFileObject.Kind kind, FileObject sibling) {
                return new SimpleJavaFileObject(URI.create("mem:///" + name + ".class"), kind) {
                    @Override public OutputStream openOutputStream() {
                        var bytes = new ByteArrayOutputStream();
                        classes.put(name, bytes);
                        return bytes;
                    }
                };
            }
        };
        if (!javac.getTask(log, memory, null, List.of("-proc:none"), null, List.of(file)).call()) return log.toString();
        StringBuilder out = new StringBuilder("ok");
        classes.forEach((name, bytes) -> out.append('\n').append(name).append(' ').append(Base64.getEncoder().encodeToString(bytes.toByteArray())));
        return out.toString();
    }

    /** Swaps in what compile() made. Returns what is wrong with it, or an empty string. */
    public static String load(String compiled) throws Exception {
        Map<String, byte[]> classes = new HashMap<>();
        compiled.lines().skip(1).map(line -> line.split(" ")).forEach(p -> classes.put(p[0], Base64.getDecoder().decode(p[1])));
        if (!classes.containsKey("Drawing")) return "Keep the class name Drawing.";
        Class<?> next = new ClassLoader(Studio.class.getClassLoader()) {
            @Override protected Class<?> loadClass(String name, boolean resolve) throws ClassNotFoundException {
                byte[] bytes = classes.get(name);
                if (bytes == null) return super.loadClass(name, resolve);
                Class<?> c = findLoadedClass(name);
                return c != null ? c : defineClass(name, bytes, 0, bytes.length);
            }
        }.loadClass("Drawing");
        Method m = method(next);
        if (m == null || m.getReturnType() != int[].class || !Modifier.isStatic(m.getModifiers())) return "Keep the method static int[] draw(int size, double turn).";
        drawing = next;
        draw = m;
        return "";
    }

    private static StandardJavaFileManager shared;
    private static StandardJavaFileManager files(JavaCompiler javac) {
        if (shared == null) shared = javac.getStandardFileManager(null, null, null);
        return shared;
    }
}
