// A stand-in for the OSGi class Eclipse JDT's JDI loads, so it runs outside an OSGi framework.
package org.eclipse.osgi.util;
public abstract class NLS {
  public static void initializeMessages(String bundle, Class<?> c) {
    var p = new java.util.Properties();
    try (var in = c.getClassLoader().getResourceAsStream(bundle.replace('.', '/') + ".properties")) {
      if (in != null) p.load(in);
    } catch (java.io.IOException e) { throw new java.io.UncheckedIOException(e); }
    for (var f : c.getDeclaredFields()) {
      int mod = f.getModifiers();
      if (f.getType() != String.class || !java.lang.reflect.Modifier.isStatic(mod) || java.lang.reflect.Modifier.isFinal(mod)) continue;
      try { f.set(null, p.getProperty(f.getName(), f.getName())); } catch (IllegalAccessException e) { throw new RuntimeException(e); }
    }
  }
  public static String bind(String message, Object binding) { return bind(message, new Object[] { binding }); }
  public static String bind(String message, Object b1, Object b2) { return bind(message, new Object[] { b1, b2 }); }
  public static String bind(String message, Object[] bindings) { return java.text.MessageFormat.format(message.replace("'", "''"), bindings); }
}
