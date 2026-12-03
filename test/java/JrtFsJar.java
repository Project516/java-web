import java.io.DataInputStream;
import java.net.URI;
import java.nio.file.FileSystems;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Map;

// The jrt file system of a JDK named by its java.home, as IDEs and build tools
// open it after checking for lib/jrt-fs.jar.
public class JrtFsJar {
  public static void main(String[] args) throws Exception {
    String home = System.getProperty("java.home");
    System.out.println("jrt-fs.jar " + Files.isRegularFile(Path.of(home, "lib", "jrt-fs.jar")));
    try (var fs = FileSystems.newFileSystem(URI.create("jrt:/"), Map.of("java.home", home))) {
      System.out.println("own instance " + (fs != FileSystems.getFileSystem(URI.create("jrt:/"))));
      try (var in = new DataInputStream(Files.newInputStream(fs.getPath("/modules/java.base/java/lang/Object.class")))) {
        System.out.printf("Object.class %08X major %d%n", in.readInt(), in.readInt() & 0xffff);
      }
      try (var mods = Files.list(fs.getPath("/packages/java.util.zip"))) {
        System.out.println("java.util.zip in " + mods.map(p -> p.getFileName().toString()).toList());
      }
      System.out.println("java.sql " + Files.isDirectory(fs.getPath("/modules/java.sql")));
    }
  }
}
