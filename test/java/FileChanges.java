import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.RandomAccessFile;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.util.Arrays;
import java.util.Random;

// Small changes to existing files, seen through every other way into them.
public class FileChanges {
    static final Random random = new Random(42);
    static long sum;

    static void mix(long v) { sum = sum * 31 + v; }

    static byte[] bytes(int n) {
        byte[] b = new byte[n];
        random.nextBytes(b);
        return b;
    }

    // random reads and writes of one file through descriptors that stay open
    static void descriptors(Path path, int size) throws IOException {
        Files.write(path, bytes(size));
        File file = path.toFile();
        try (RandomAccessFile a = new RandomAccessFile(file, "rw");
             RandomAccessFile b = new RandomAccessFile(file, "r");
             FileOutputStream append = new FileOutputStream(file, true);
             FileChannel channel = FileChannel.open(path, StandardOpenOption.READ, StandardOpenOption.WRITE)) {
            for (int i = 0; i < 3000; i++) {
                long length = a.length();
                long at = random.nextInt((int) length + 20);
                switch (random.nextInt(12)) {
                    case 0 -> { a.seek(at); a.write(random.nextInt(256)); }
                    case 1 -> { a.seek(at); a.write(bytes(random.nextInt(40))); }
                    case 2 -> { a.seek(at); mix(a.read()); mix(a.read()); }
                    case 3, 4 -> { b.seek(at); mix(b.read()); mix(b.read()); mix(b.getFilePointer()); }
                    case 5 -> { b.seek(at); byte[] r = new byte[random.nextInt(random.nextInt(50) == 0 ? 20000 : 600)]; mix(b.read(r)); mix(Arrays.hashCode(r)); }
                    case 6 -> append.write(random.nextInt(256));
                    case 7 -> append.write(bytes(random.nextInt(9)));
                    case 8 -> mix(channel.write(ByteBuffer.wrap(bytes(random.nextInt(9))), at));
                    case 9 -> { ByteBuffer r = ByteBuffer.allocate(16); mix(channel.read(r, at)); mix(Arrays.hashCode(r.array())); }
                    case 10 -> {
                        if (random.nextInt(8) == 0) a.setLength(Math.max(1, length - random.nextInt(9000)));
                        else if (random.nextInt(8) == 0) a.setLength(length + random.nextInt(100));
                        else channel.force(false);
                    }
                    default -> mix(file.length());
                }
            }
            mix(Arrays.hashCode(Files.readAllBytes(path)));
        }
        mix(Arrays.hashCode(Files.readAllBytes(path)));
    }

    // each change opens the file again
    static void reopened(Path path) throws IOException {
        for (int i = 0; i < 300; i++) {
            Files.writeString(path, "line " + i + "\n", StandardOpenOption.CREATE, StandardOpenOption.APPEND);
            if (i % 7 == 0) {
                try (RandomAccessFile f = new RandomAccessFile(path.toFile(), "rw")) {
                    f.seek(random.nextInt((int) f.length()));
                    f.write('#');
                }
            }
            if (i % 11 == 0) try (var in = new FileInputStream(path.toFile())) { mix(in.read()); mix(in.available()); }
        }
        mix(Arrays.hashCode(Files.readAllBytes(path)));
    }

    // a new file that is read, measured and forced while it is still being written
    static void growing(Path path) throws IOException {
        try (var out = new FileOutputStream(path.toFile()); var in = new FileInputStream(path.toFile())) {
            for (int i = 0; i < 40; i++) {
                out.write(bytes(random.nextInt(9000)));
                out.write(i);
                mix(path.toFile().length());
                out.getFD().sync();
                mix(in.skip(random.nextInt(5000)));
                mix(in.read());
            }
        }
        mix(Arrays.hashCode(Files.readAllBytes(path)));
        Path other = path.resolveSibling("renamed");
        try (var out = new FileOutputStream(path.toFile(), true)) {
            out.write(1);
            Files.move(path, other, StandardCopyOption.REPLACE_EXISTING);
            out.write(2);
            mix(other.toFile().length());
            Files.delete(other);
            out.write(3);
        }
        mix(Files.exists(other) ? 1 : 0);
    }

    static void transfers(Path from, Path to) throws IOException {
        Files.write(from, bytes(700_000));
        Files.write(to, bytes(1000));
        try (FileChannel a = FileChannel.open(from, StandardOpenOption.READ, StandardOpenOption.WRITE);
             FileChannel b = FileChannel.open(to, StandardOpenOption.READ, StandardOpenOption.WRITE)) {
            a.position(5);
            b.position(10);
            mix(a.transferTo(100, 500_000, b));
            mix(a.position() * 1_000_000 + b.position());
            mix(a.transferTo(699_000, 5000, b));
            mix(a.transferTo(800_000, 5000, b));
            mix(b.position());
            mix(b.transferFrom(a, 40, 300_000));
            mix(a.position() * 1_000_000 + b.position());
            mix(b.transferFrom(a, b.size() + 1, 10));
            mix(b.transferFrom(a, b.size(), 2_000_000));
            mix(a.position() * 1_000_000 + b.size());
            mix(a.transferTo(0, 100_000, a.position(200_000)));
            mix(a.position());
            mix(a.size());
        }
        try (FileChannel a = FileChannel.open(from);
             FileChannel b = FileChannel.open(to, StandardOpenOption.APPEND)) {
            mix(a.transferTo(0, 50_000, b));
            mix(b.size());
            try {
                b.transferTo(0, 10, a);
            } catch (RuntimeException e) {
                System.out.println(e.getClass().getSimpleName());
            }
        }
        try (FileChannel zero = FileChannel.open(Path.of("/dev/zero"));
             FileChannel b = FileChannel.open(to, StandardOpenOption.WRITE)) {
            mix(b.transferFrom(zero, 3, 10));
        }
        mix(Arrays.hashCode(Files.readAllBytes(from)));
        mix(Arrays.hashCode(Files.readAllBytes(to)));
    }

    public static void main(String[] args) throws Exception {
        Path dir = Files.createTempDirectory("changes");
        for (int size : new int[] {1, 100, 20_000, 200_000, 5_000_000}) {
            descriptors(dir.resolve("d" + size), size);
            System.out.println(size + " " + sum);
        }
        reopened(dir.resolve("log"));
        System.out.println(sum);
        growing(dir.resolve("grow"));
        System.out.println(sum);
        transfers(dir.resolve("from"), dir.resolve("to"));
        System.out.println(sum);
        try (var files = Files.list(dir)) {
            for (Path p : files.toList()) Files.delete(p);
        }
        Files.delete(dir);
    }
}
