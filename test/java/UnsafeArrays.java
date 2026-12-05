// javac: --add-exports java.base/jdk.internal.misc=ALL-UNNAMED
// java: --add-exports java.base/jdk.internal.misc=ALL-UNNAMED
import jdk.internal.misc.Unsafe;

// Unsafe element access in loops hot enough to compile: arrays of the
// accessed kind, arrays of another kind, and native memory; then the number
// formatting and concatenation built on them.
public class UnsafeArrays {
  static final Unsafe U = Unsafe.getUnsafe();
  static final long B = Unsafe.ARRAY_BYTE_BASE_OFFSET, S = Unsafe.ARRAY_SHORT_BASE_OFFSET, C = Unsafe.ARRAY_CHAR_BASE_OFFSET,
      I = Unsafe.ARRAY_INT_BASE_OFFSET, J = Unsafe.ARRAY_LONG_BASE_OFFSET, F = Unsafe.ARRAY_FLOAT_BASE_OFFSET, D = Unsafe.ARRAY_DOUBLE_BASE_OFFSET;

  static long sameKind(int round) {
    byte[] b = new byte[16];
    short[] s = new short[16];
    char[] c = new char[16];
    int[] in = new int[16];
    long[] l = new long[16];
    float[] f = new float[16];
    double[] d = new double[16];
    long sum = 0;
    for (int i = 0; i < 16; i++) {
      int v = round * 31 + i * 977;
      U.putByte(b, B + i, (byte) v);
      U.putShort(s, S + 2L * i, (short) v);
      U.putChar(c, C + 2L * i, (char) v);
      U.putInt(in, I + 4L * i, v * 65537);
      U.putLong(l, J + 8L * i, (long) v * 0x1_0000_0001L);
      U.putFloat(f, F + 4L * i, v / 7f);
      U.putDouble(d, D + 8L * i, v / 7.0);
      U.putIntVolatile(in, I + 4L * ((i + 1) & 15), U.getIntVolatile(in, I + 4L * i) ^ v);
      sum += U.getByte(b, B + i) + U.getShort(s, S + 2L * i) + U.getChar(c, C + 2L * i) + U.getInt(in, I + 4L * i)
          + U.getLong(l, J + 8L * i) + (long) (U.getFloat(f, F + 4L * i) * 3) + (long) (U.getDouble(d, D + 8L * i) * 3)
          + U.getLongVolatile(l, J + 8L * i);
    }
    return sum;
  }

  static long otherKind(int round) {
    byte[] b = new byte[32];
    long sum = 0;
    for (int i = 0; i < 4; i++) {
      U.putInt(b, B + 4L * i, round * 0x01020304 + i);
      U.putLong(b, B + 16 + 8L * (i & 1), round * 0x0102030405060708L - i);
      U.putShort(b, B + 2L * i, (short) (round - i));
      sum += U.getInt(b, B + 4L * i) + U.getLong(b, B + 16 + 8L * (i & 1)) + U.getChar(b, B + 2L * i) + U.getByte(b, B + 7L * i);
    }
    return sum;
  }

  static long nativeMemory(long address, int round) {
    long sum = 0;
    for (int i = 0; i < 8; i++) {
      U.putInt(null, address + 4L * i, round + i);
      sum += U.getInt(null, address + 4L * i) + U.getByte(null, address + i);
    }
    return sum;
  }

  public static void main(String[] args) {
    long address = U.allocateMemory(64);
    long same = 0, other = 0, mem = 0;
    for (int round = 0; round < 3000; round++) {
      same += sameKind(round);
      other += otherKind(round);
      mem += nativeMemory(address, round);
    }
    U.freeMemory(address);
    System.out.println("same kind " + same);
    System.out.println("other kind " + other);
    System.out.println("native memory " + mem);

    long numbers = 0;
    StringBuilder last = new StringBuilder();
    int[] ints = {0, 1, -1, 9, 10, 99, 100, -100, 12345, -98765, Integer.MAX_VALUE, Integer.MIN_VALUE};
    long[] longs = {0, -1, 1234567890123L, -987654321098765L, Long.MAX_VALUE, Long.MIN_VALUE};
    for (int round = 0; round < 3000; round++) {
      for (int v : ints) numbers += Integer.toString(v + round).hashCode() + ("id=" + (v - round) + " ok").hashCode();
      for (long v : longs) numbers += Long.toString(v - round).hashCode() + String.valueOf((char) ('a' + round % 26)).hashCode();
      if (round % 1000 == 999) last.append(round).append(':').append(-round * 7L).append(' ');
    }
    System.out.println("numbers " + numbers);
    System.out.println(last);
  }
}
