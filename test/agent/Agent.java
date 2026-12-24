import java.lang.instrument.ClassFileTransformer;
import java.lang.instrument.Instrumentation;
import java.security.ProtectionDomain;

// A Java agent: prints what premain gets, and rewrites the string "before" to "AFTER!" in the
// classes of package app that class loaders define, printing each class it is given there
// and in java.sql.
public class Agent {
  public static void premain(String options, Instrumentation inst) {
    System.out.println("premain " + options + " redefine=" + inst.isRedefineClassesSupported()
        + " retransform=" + inst.isRetransformClassesSupported());
    inst.addTransformer(new ClassFileTransformer() {
      @Override
      public byte[] transform(Module module, ClassLoader loader, String name, Class<?> redefined,
          ProtectionDomain pd, byte[] bytes) {
        if (name != null && name.startsWith("java/sql/")) System.out.println("transform is given " + name);
        if (name == null || !name.startsWith("app/")) return null;
        System.out.println("transform " + name + " by " + loader.getClass().getSimpleName()
            + ", named module " + module.isNamed() + ", domain " + (pd != null));
        return replace(bytes, "before".getBytes(), "AFTER!".getBytes());
      }
    });
  }

  static byte[] replace(byte[] bytes, byte[] from, byte[] to) {
    byte[] out = bytes.clone();
    outer:
    for (int i = 0; i + from.length <= out.length; i++) {
      for (int j = 0; j < from.length; j++) if (out[i + j] != from[j]) continue outer;
      System.arraycopy(to, 0, out, i, to.length);
    }
    return out;
  }
}
