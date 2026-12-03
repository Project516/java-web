import java.net.URI;
import java.nio.file.*;
import java.util.*;
import java.util.stream.*;

// Walks jrt:/ as an indexer does: every module, every file read.
public class JrtWalk {
  public static void main(String[] args) throws Exception {
    FileSystem fs = FileSystems.getFileSystem(URI.create("jrt:/"));
    List<String> modules;
    try (Stream<Path> s = Files.list(fs.getPath("/modules"))) {
      modules = s.map(p -> p.getFileName().toString()).sorted().toList();
    }
    Set<String> linked = new TreeSet<>();
    try (Stream<Path> pkgs = Files.list(fs.getPath("/packages"))) {
      for (Path pkg : (Iterable<Path>) pkgs::iterator) {
        try (Stream<Path> s = Files.list(pkg)) {
          s.forEach(p -> linked.add(p.getFileName().toString()));
        }
      }
    }
    int files = 0, failed = 0;
    for (String m : modules) {
      try (Stream<Path> s = Files.walk(fs.getPath("/modules", m))) {
        for (Path p : (Iterable<Path>) s.filter(Files::isRegularFile)::iterator) {
          try {
            Files.readAllBytes(p);
            files++;
          } catch (Exception e) {
            if (failed++ == 0) System.out.println(p + ": " + e);
          }
        }
      }
    }
    System.out.println("jdk.localedata in /modules: " + modules.contains("jdk.localedata"));
    System.out.println("jdk.localedata in /packages: " + linked.contains("jdk.localedata"));
    System.out.println("modules in /packages are in /modules: " + modules.containsAll(linked));
    System.out.println("java.base files: " + (files > 5000));
    System.out.println("failed reads: " + failed);
  }
}
