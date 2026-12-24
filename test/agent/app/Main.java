package app;

import java.net.URL;
import java.net.URLClassLoader;
import java.nio.file.Path;
import java.util.function.Supplier;

// Run with Agent: its transformer rewrites the strings of the classes the app class loader and a
// URLClassLoader define, and is not given the hidden class of the lambda.
public class Main {
  public static void main(String[] args) throws Exception {
    System.out.println("main says before");
    Supplier<String> s = () -> "lambda says before";
    System.out.println(s.get());
    // the first class of a JDK package, and one after it
    for (String name : new String[] {"java.sql.Types", "java.sql.DriverPropertyInfo"}) Class.forName(name);
    URL extra = Path.of(args[0]).toUri().toURL();
    try (URLClassLoader l = new URLClassLoader(new URL[] {extra}, Main.class.getClassLoader())) {
      System.out.println(l.loadClass("app.Extra").getMethod("say").invoke(null));
    }
  }
}
