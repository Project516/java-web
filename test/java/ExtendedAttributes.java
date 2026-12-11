import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.file.*;
import java.nio.file.attribute.*;

// Extended attribute calls on a file system without them fail with
// FileSystemException rather than an unlinked native error.
public class ExtendedAttributes {
  public static void main(String[] args) throws Exception {
    Path f = Files.createTempFile("xattr", ".tmp");
    Path copy = f.resolveSibling(f.getFileName() + ".copy");
    try {
      UserDefinedFileAttributeView user = Files.getFileAttributeView(f, UserDefinedFileAttributeView.class);
      System.out.println("list " + user.list());
      System.out.println("size missing " + failsWithFse(() -> user.size("missing")));
      System.out.println("read missing " + failsWithFse(() -> user.read("missing", ByteBuffer.allocate(8))));
      System.out.println("delete missing " + failsWithFse(() -> user.delete("missing")));
      boolean userSupported = Files.getFileStore(f).supportsFileAttributeView(UserDefinedFileAttributeView.class);
      System.out.println("write " + (failsWithFse(() -> user.write("k", ByteBuffer.wrap(new byte[]{1}))) == !userSupported));

      DosFileAttributeView dos = Files.getFileAttributeView(f, DosFileAttributeView.class);
      boolean dosSupported = Files.getFileStore(f).supportsFileAttributeView(DosFileAttributeView.class);
      System.out.println("dos read " + (dos == null || failsWithFse(dos::readAttributes) == !dosSupported));
      System.out.println("dos clear " + (dos == null || failsWithFse(() -> dos.setReadOnly(false)) == !dosSupported));
      System.out.println("dos set " + (dos == null || failsWithFse(() -> dos.setReadOnly(true)) == !dosSupported));
      if (dos != null && dosSupported) dos.setReadOnly(false);

      Files.copy(f, copy, StandardCopyOption.COPY_ATTRIBUTES);
      System.out.println("copy " + Files.exists(copy));
    } finally {
      Files.deleteIfExists(copy);
      Files.deleteIfExists(f);
    }
  }

  interface Op { void run() throws IOException; }

  static boolean failsWithFse(Op op) throws IOException {
    try {
      op.run();
      return false;
    } catch (FileSystemException e) {
      return true;
    }
  }
}
