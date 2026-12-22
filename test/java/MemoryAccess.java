import java.lang.foreign.Arena;
import java.lang.foreign.MemorySegment;
import java.lang.foreign.ValueLayout;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.Random;

// Buffer and memory segment accesses from code hot enough to be compiled: each
// type, byte order and alignment, then closed and confined arenas.
public class MemoryAccess {
    static long sum(ByteBuffer b, int seed) {
        Random r = new Random(seed);
        long h = 0;
        int n = b.capacity() - 8;
        for (int i = 0; i < 3000; i++) {
            int at = r.nextInt(n);
            switch (i % 7) {
                case 0 -> { b.put(at, (byte) i); h = h * 31 + b.get(at + 1); }
                case 1 -> { b.putShort(at, (short) (i * 77)); h = h * 31 + b.getShort(at + 1); }
                case 2 -> { b.putChar(at, (char) (i * 7777)); h = h * 31 + b.getChar(at + 1); }
                case 3 -> { b.putInt(at, r.nextInt()); h = h * 31 + b.getInt(at + 1); }
                case 4 -> { b.putLong(at, r.nextLong()); h = h * 31 + b.getLong(at + 1); }
                case 5 -> { b.putFloat(at, r.nextFloat()); h = h * 31 + Float.floatToIntBits(b.getFloat(at)); }
                default -> { b.putDouble(at, r.nextDouble()); h = h * 31 + Double.doubleToLongBits(b.getDouble(at)); }
            }
        }
        return h;
    }

    static final ValueLayout.OfInt BIG = ValueLayout.JAVA_INT_UNALIGNED.withOrder(ByteOrder.BIG_ENDIAN);

    static long sum(MemorySegment s) {
        long h = 0;
        for (int i = 0; i < 3000; i++) {
            long at = i * 13L % (s.byteSize() - 8);
            s.set(ValueLayout.JAVA_LONG_UNALIGNED, at, h ^ i);
            s.set(BIG, at + 3, i * 31);
            h = h * 31 + s.get(ValueLayout.JAVA_INT_UNALIGNED, at) + s.get(BIG, at) + s.get(ValueLayout.JAVA_BYTE, at + 5)
                + s.get(ValueLayout.JAVA_SHORT_UNALIGNED, at + 1) + s.get(ValueLayout.JAVA_CHAR_UNALIGNED, at + 2);
            s.set(ValueLayout.JAVA_FLOAT_UNALIGNED, at, i * 0.37f);
            h = h * 31 + Float.floatToIntBits(s.get(ValueLayout.JAVA_FLOAT_UNALIGNED, at));
            s.set(ValueLayout.JAVA_DOUBLE_UNALIGNED, at, i * -0.37);
            h = h * 31 + Double.doubleToLongBits(s.get(ValueLayout.JAVA_DOUBLE_UNALIGNED, at));
        }
        return h;
    }

    static int first(MemorySegment s) {
        return s.get(ValueLayout.JAVA_INT, 4);
    }

    static void store(MemorySegment s, int v) {
        s.set(ValueLayout.JAVA_INT, 4, v);
    }

    static void fails(String what, Runnable r) {
        try {
            r.run();
            System.out.println(what + " ran");
        } catch (RuntimeException e) {
            StackTraceElement top = e.getStackTrace()[0];
            System.out.println(what + " " + e + " at " + top.getClassName() + "." + top.getMethodName());
        }
    }

    public static void main(String[] args) throws Exception {
        for (int round = 0; round < 3; round++) {
            for (ByteOrder order : new ByteOrder[] {ByteOrder.BIG_ENDIAN, ByteOrder.LITTLE_ENDIAN}) {
                System.out.println(order + " heap " + sum(ByteBuffer.allocate(300).order(order), 1)
                    + " slice " + sum(ByteBuffer.allocate(303).position(3).slice().order(order), 2)
                    + " direct " + sum(ByteBuffer.allocateDirect(300).order(order), 1)
                    + " direct slice " + sum(ByteBuffer.allocateDirect(301).position(1).slice().order(order), 2));
            }
        }
        System.out.println("byte[] " + sum(MemorySegment.ofArray(new byte[200])));
        System.out.println("long[] " + sum(MemorySegment.ofArray(new long[25])));
        System.out.println("global " + sum(Arena.global().allocate(200)));
        // memory an arena hands out is clear, also when an earlier one left it dirty
        long dirty = 0;
        for (int size : new int[] {1, 7, 8, 13, 64, 100, 4096, 5000, 1 << 20}) {
            for (int align : new int[] {1, 16, 64, 4096}) {
                try (Arena a = Arena.ofConfined()) {
                    a.allocate(size, align).fill((byte) 0x5a);
                }
                try (Arena a = Arena.ofConfined()) {
                    MemorySegment m = a.allocate(size, align), after = a.allocate(8, 8);
                    after.set(ValueLayout.JAVA_LONG, 0, -1L);
                    dirty += m.mismatch(MemorySegment.ofArray(new byte[size])) + 1 + m.address() % align + after.get(ValueLayout.JAVA_LONG, 0) + 1;
                }
            }
        }
        System.out.println("dirty " + dirty);
        Arena confined = Arena.ofConfined(), shared = Arena.ofShared();
        MemorySegment c = confined.allocate(200, 8), s = shared.allocate(200, 8);
        System.out.println("confined " + sum(c) + " shared " + sum(s));
        int h = 0;
        for (int i = 0; i < 5000; i++) {
            store(c, i);
            store(s, i * 3);
            h = h * 31 + first(c) + first(s);
        }
        System.out.println("hot " + h);
        Thread t = new Thread(() -> {
            fails("confined read elsewhere", () -> first(c));
            fails("confined write elsewhere", () -> store(c, 1));
            fails("shared elsewhere", () -> store(s, 9));
        });
        t.start();
        t.join();
        Thread.ofVirtual().start(() -> fails("confined read on a virtual thread", () -> first(c))).join();
        System.out.println("still " + first(c) + " " + first(s));
        ByteBuffer view = c.asByteBuffer().order(ByteOrder.nativeOrder());
        System.out.println("view " + view.getInt(4));
        confined.close();
        shared.close();
        for (int i = 0; i < 3; i++) {
            fails("confined closed", () -> first(c));
            fails("shared closed", () -> store(s, 1));
            fails("view closed", () -> view.getInt(4));
        }
        try { Arena.global().allocate(4).get(ValueLayout.JAVA_INT, 1); } catch (IndexOutOfBoundsException e) { System.out.println("out of bounds"); }
        fails("buffer bounds", () -> ByteBuffer.allocateDirect(8).getInt(5));
    }
}
