import java.security.ProtectionDomain;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CountDownLatch;

// Classes of the JDK's own modules through the platform and application loaders:
// several of each package, so that all but the first are not defined by the loader.
public class JdkModuleClasses {
  static final String[] NAMES = {
    "java.sql.Date", "java.sql.Time", "java.sql.Timestamp", "java.sql.SQLDataException", "java.sql.BatchUpdateException",
    "com.sun.source.tree.Tree", "com.sun.source.tree.ClassTree", "com.sun.source.tree.MethodTree",
    "com.sun.source.util.SimpleTreeVisitor", "com.sun.source.util.TreePath", "com.sun.source.util.Trees",
    "javax.tools.SimpleJavaFileObject", "javax.tools.ForwardingJavaFileManager", "javax.tools.DiagnosticCollector",
  };

  static final class Child extends ClassLoader {
    final List<String> asked = new ArrayList<>();
    Child() { super(ClassLoader.getSystemClassLoader()); }
    @Override protected Class<?> loadClass(String name, boolean resolve) throws ClassNotFoundException {
      asked.add(name);
      return super.loadClass(name, resolve);
    }
  }

  public static void main(String[] args) throws Exception {
    ClassLoader app = ClassLoader.getSystemClassLoader();
    Child child = new Child();
    ProtectionDomain previous = null;
    for (String name : NAMES) {
      Class<?> c = Class.forName(name, false, child);
      ProtectionDomain pd = c.getProtectionDomain();
      Package p = c.getPackage();
      System.out.println(name + " " + c.getClassLoader().getName() + " " + c.getModule().getName() + " " + (c == Class.forName(name, true, app)));
      System.out.println("  " + pd.getCodeSource().getLocation() + " " + pd.getCodeSource().getCertificates() + " " + (pd.getClassLoader() == c.getClassLoader()) + " " + (pd == previous) + " " + c.getSigners());
      System.out.println("  " + p.getName() + " " + p.getImplementationVersion() + " " + p.isSealed() + " " + (p == c.getClassLoader().getDefinedPackage(p.getName())) + " " + c.getSuperclass() + " " + c.getInterfaces().length);
      previous = pd;
    }
    System.out.println(child.asked);
    var packages = new ArrayList<String>();
    for (ClassLoader l = app; l != null; l = l.getParent())
      for (Package p : l.getDefinedPackages()) if (p.getName().startsWith("java.sql") || p.getName().startsWith("com.sun.source")) packages.add(l.getName() + ":" + p.getName());
    packages.sort(null);
    System.out.println(packages);
    for (String missing : new String[] {"java.sql.Missing", "com.sun.source.tree.Missing"}) {
      try {
        Class.forName(missing, false, app);
      } catch (ClassNotFoundException e) {
        System.out.println(e.getMessage() + " " + e.getCause());
      }
    }
    threads();
  }

  static void threads() throws Exception {
    String[] names = {
      "java.sql.SQLException", "java.sql.SQLWarning", "java.sql.DataTruncation", "java.sql.SQLTimeoutException",
      "java.sql.SQLRecoverableException", "java.sql.SQLTransientException", "java.sql.SQLTransactionRollbackException",
      "com.sun.source.tree.BlockTree", "com.sun.source.tree.IfTree", "com.sun.source.util.TreeScanner",
      "com.sun.source.util.TreePathScanner", "javax.tools.ForwardingFileObject", "javax.tools.ForwardingJavaFileObject",
    };
    var start = new CountDownLatch(1);
    Class<?>[][] loaded = new Class<?>[4][names.length];
    List<Thread> threads = new ArrayList<>();
    for (int i = 0; i < loaded.length; i++) {
      int id = i;
      var t = new Thread(() -> {
        try {
          start.await();
          for (int k = 0; k < names.length; k++) {
            int n = id % 2 == 0 ? k : names.length - 1 - k;
            loaded[id][n] = Class.forName(names[n], true, ClassLoader.getSystemClassLoader());
          }
        } catch (Exception e) {
          throw new AssertionError(e);
        }
      });
      threads.add(t);
      t.start();
    }
    start.countDown();
    for (Thread t : threads) t.join();
    boolean same = true;
    for (Class<?>[] row : loaded) for (int k = 0; k < names.length; k++) same &= row[k] != null && row[k] == loaded[0][k];
    System.out.println("threads " + same);
  }
}
