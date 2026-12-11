import java.nio.ByteBuffer;
import java.nio.MappedByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;

// Memory-mapped files, attribute-preserving copies and file stores.
public class MappedFiles {
    public static void main(String[] args) throws Exception {
        Path dir = Files.createTempDirectory("mapped");
        Path file = dir.resolve("data");
        Files.writeString(file, "0123456789");
        try (FileChannel ch = FileChannel.open(file, StandardOpenOption.READ, StandardOpenOption.WRITE)) {
            MappedByteBuffer map = ch.map(FileChannel.MapMode.READ_WRITE, 2, 4);
            map.load();
            System.out.println("loaded " + map.isLoaded() + " " + (char) map.get(0));
            map.put(0, (byte) 'a').put(1, (byte) 'b');
            map.force();
            System.out.println("after force " + Files.readString(file));
            // an older mapping of the range must not undo a later write to it
            MappedByteBuffer whole = ch.map(FileChannel.MapMode.READ_WRITE, 0, 10);
            ch.write(ByteBuffer.wrap(new byte[] {'X', 'Y'}), 6);
            whole.put(0, (byte) 'z');
            whole.force();
            System.out.println("older mapping " + Files.readString(file));
            // a write through the channel reaches the mapping, and putting the
            // old byte back writes it again
            ch.write(ByteBuffer.wrap(new byte[] {'B'}), 0);
            System.out.println("mapping sees " + (char) whole.get(0));
            whole.put(0, (byte) 'z');
            whole.force();
            System.out.println("put back " + Files.readString(file));
            MappedByteBuffer ro = ch.map(FileChannel.MapMode.READ_ONLY, 0, 3);
            System.out.println("read only " + (char) ro.get(2));
        }
        // forcing one mapping keeps another one's change that is not forced yet
        Path abc = dir.resolve("abc");
        Files.writeString(abc, "abc");
        try (FileChannel ch = FileChannel.open(abc, StandardOpenOption.READ, StandardOpenOption.WRITE)) {
            MappedByteBuffer a = ch.map(FileChannel.MapMode.READ_WRITE, 0, 3);
            MappedByteBuffer b = ch.map(FileChannel.MapMode.READ_WRITE, 0, 3);
            a.put(0, (byte) 'X').put(2, (byte) 'Z');
            b.put(1, (byte) 'Y');
            a.force();
            System.out.println("pending kept " + (char) b.get(1));
            b.force();
            System.out.println("both " + Files.readString(abc));
            // a channel write reaches a mapping even when it writes what the file holds
            b.put(1, (byte) 'Q');
            ch.write(ByteBuffer.wrap(new byte[] {'Y'}), 1);
            System.out.println("channel wins " + (char) b.get(1));
        }
        Files.delete(abc);
        Path copy = Files.copy(file, dir.resolve("copy"), StandardCopyOption.COPY_ATTRIBUTES);
        System.out.println("copy " + Files.readString(copy));
        System.out.println("store " + Files.getFileStore(file).isReadOnly());
        Files.delete(copy);
        Files.delete(file);
        Files.delete(dir);
    }
}
