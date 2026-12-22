import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.ObjectInputStream;
import java.io.ObjectOutputStream;
import java.security.SecureRandom;
import java.util.Arrays;
import java.util.HexFormat;
import java.util.Random;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicLong;

// Random's sequence and its subclasses, hex and UUID strings, Long's bit
// gather and scatter, and BigInteger shifts.
public class RandomBits {
  static class Counting extends Random {
    int calls;

    Counting(long seed) { super(seed); }

    @Override
    protected int next(int bits) {
      calls++;
      return super.next(bits);
    }

    int raw(int bits) { return super.next(bits); }
  }

  static long hash;

  static void add(Object o) { hash = hash * 31 + o.hashCode(); }

  public static void main(String[] args) throws Exception {
    for (long seed : new long[] {0, 1, -1, 42, Long.MIN_VALUE, Long.MAX_VALUE, 0x5DEECE66DL}) {
      Random r = new Random(seed);
      for (int i = 0; i < 20000; i++) {
        add(r.nextInt());
        add(r.nextInt(1 + i));
        add(r.nextLong());
        add(r.nextBoolean());
        add(r.nextFloat());
        add(r.nextDouble());
        add(r.nextGaussian());
      }
      System.out.println(seed + " " + r.nextLong() + " " + hash);
      r.setSeed(seed);
      System.out.println(r.nextInt() + " " + r.nextGaussian());
    }
    Counting c = new Counting(7);
    for (int i = 0; i < 10000; i++) add(c.nextLong() + c.nextInt(100));
    for (int bits = -70; bits <= 70; bits++) add(c.raw(bits));
    System.out.println("subclass " + c.calls + " " + hash);

    ByteArrayOutputStream bytes = new ByteArrayOutputStream();
    Random saved = new Random(99);
    saved.nextGaussian();
    try (ObjectOutputStream out = new ObjectOutputStream(bytes)) {
      out.writeObject(saved);
    }
    Random restored = (Random) new ObjectInputStream(new ByteArrayInputStream(bytes.toByteArray())).readObject();
    System.out.println("serial " + HexFormat.of().formatHex(bytes.toByteArray()));
    System.out.println(saved.nextGaussian() + " " + restored.nextGaussian() + " " + saved.nextLong() + " " + restored.nextLong());
    var field = Random.class.getDeclaredField("seed");
    System.out.println(field.getType().getSimpleName());
    System.out.println(new SecureRandom().nextInt(1) + " " + new SecureRandom().ints(5, 3, 4).sum());
    System.out.println(new Random(5).ints(1000, -5, 500).sum() + " " + new Random(5).doubles(100).sum());

    Random r = new Random(3);
    long[] edges = {0, 1, -1, Long.MIN_VALUE, Long.MAX_VALUE, 0xffffffffL, 1L << 32, -(1L << 32), 0x5555555555555555L, 0x80000001L};
    for (long x : edges) for (long m : edges) add(Long.compress(x, m) * 31 + Long.expand(x, m));
    for (int i = 0; i < 50000; i++) {
      long x = r.nextLong(), m = switch (i % 4) {
        case 0 -> r.nextLong();
        case 1 -> r.nextLong() & r.nextLong() & r.nextLong();
        case 2 -> r.nextLong() | r.nextLong() | r.nextLong();
        default -> -1L >>> r.nextInt(64) << r.nextInt(64);
      };
      add(Long.compress(x, m));
      add(Long.expand(x, m));
      add(new UUID(x, m).toString());
    }
    System.out.println("bits " + hash);
    System.out.println(new UUID(0, 0) + " " + new UUID(-1, Long.MIN_VALUE) + " " + UUID.nameUUIDFromBytes(new byte[] {1}));
    String id = UUID.randomUUID().toString();
    System.out.println(id.length() + " " + id.equals(UUID.fromString(id).toString()) + " " + id.charAt(14));

    byte[] data = new byte[20000];
    r.nextBytes(data);
    HexFormat[] formats = {HexFormat.of(), HexFormat.of().withUpperCase(), HexFormat.ofDelimiter(":"), HexFormat.ofDelimiter("é").withUpperCase(),
        HexFormat.ofDelimiter("→"), HexFormat.ofDelimiter(", "), HexFormat.of().withPrefix("0x"), HexFormat.of().withSuffix(";")};
    for (HexFormat f : formats) {
      for (int len : new int[] {0, 1, 2, 17, 10000}) {
        String s = f.formatHex(data, 3, 3 + len);
        add(s);
        add(f.formatHex(new StringBuilder("<"), data, 3, 3 + len).toString());
        add(Arrays.hashCode(f.parseHex(s)));
      }
      System.out.println(f.formatHex(data, 0, 4) + " " + hash);
    }
    for (int[] range : new int[][] {{-1, 0}, {0, 20001}, {5, 4}}) {
      try {
        HexFormat.of().formatHex(data, range[0], range[1]);
      } catch (IndexOutOfBoundsException e) {
        System.out.println(e.getMessage());
      }
    }

    for (int i = 0; i < 3000; i++) {
      var x = new java.math.BigInteger(1 + r.nextInt(3000), r);
      if (r.nextBoolean()) x = x.negate();
      int n = i % 7 == 0 ? 32 * r.nextInt(5) : r.nextInt(200);
      add(x.shiftLeft(n));
      add(x.shiftRight(n));
    }
    System.out.println("shifts " + hash);
    System.out.println(new AtomicLong(5).incrementAndGet());
  }
}
