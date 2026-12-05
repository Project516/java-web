import java.lang.invoke.MethodHandles;
import java.lang.invoke.VarHandle;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.*;

// Unsafe's accessors and atomics on fields, arrays and native memory, in loops
// long enough to be compiled
public class UnsafeCompiled {
    volatile int i;
    volatile long l;
    volatile Object o;
    static final VarHandle I, L, O, INTS, BYTES_AS_LONGS;
    static {
        try {
            var lookup = MethodHandles.lookup();
            I = lookup.findVarHandle(UnsafeCompiled.class, "i", int.class);
            L = lookup.findVarHandle(UnsafeCompiled.class, "l", long.class);
            O = lookup.findVarHandle(UnsafeCompiled.class, "o", Object.class);
            INTS = MethodHandles.arrayElementVarHandle(int[].class);
            BYTES_AS_LONGS = MethodHandles.byteArrayViewVarHandle(long[].class, ByteOrder.BIG_ENDIAN);
        } catch (ReflectiveOperationException e) {
            throw new ExceptionInInitializerError(e);
        }
    }

    public static void main(String[] args) {
        UnsafeCompiled u = new UnsafeCompiled();
        int[] ints = new int[8];
        byte[] bytes = new byte[64];
        AtomicLong al = new AtomicLong(5);
        AtomicInteger ai = new AtomicInteger();
        AtomicReferenceArray<String> ar = new AtomicReferenceArray<>(4);
        AtomicBoolean ab = new AtomicBoolean();
        ByteBuffer direct = ByteBuffer.allocateDirect(64);
        ConcurrentHashMap<String, Integer> m = new ConcurrentHashMap<>();
        long sum = 0;
        int fails = 0;
        for (int n = 0; n < 100_000; n++) {
            I.setVolatile(u, n);
            sum += (int) I.getAndAdd(u, 3);
            if (!I.compareAndSet(u, n + 3, n)) fails++;
            if (I.compareAndSet(u, -1, 0)) fails += 100;
            L.setRelease(u, (long) n << 33);
            sum += (long) L.getAndAdd(u, 1L) >> 33;
            sum += (long) L.compareAndExchange(u, ((long) n << 33) + 1, 7L);
            Object prev = O.getAndSet(u, n % 3 == 0 ? "a" : null);
            if (prev != null) sum++;
            INTS.setOpaque(ints, n & 7, n);
            sum += (int) INTS.getAcquire(ints, (n + 1) & 7);
            if (INTS.weakCompareAndSetPlain(ints, n & 7, n, n * 2)) sum += ints[n & 7];
            BYTES_AS_LONGS.set(bytes, (n & 7) * 8, (long) n * 0x10001L);
            sum += (long) BYTES_AS_LONGS.get(bytes, ((n + 3) & 7) * 8);
            direct.putInt((n & 15) * 4, n);
            sum += direct.getInt(((n + 5) & 15) * 4);
            sum += al.incrementAndGet() + al.getAndAdd(-1) + ai.getAndIncrement();
            ar.lazySet(n & 3, n % 5 == 0 ? null : "s" + (n & 3));
            if (ar.compareAndSet(n & 3, null, "z")) sum += 2;
            if (ab.compareAndSet(n % 2 == 0, n % 2 != 0)) sum += 5;
            m.merge("k" + (n & 255), 1, Integer::sum);
            if (String.class.isInstance(n % 4 == 0 ? (Object) "x" : (Object) n)) sum += 11;
        }
        System.out.println(sum + " " + fails + " " + u.i + " " + u.l + " " + u.o);
        System.out.println(java.util.Arrays.toString(ints) + " " + al + " " + ai + " " + ar + " " + ab);
        System.out.println(m.get("k7") + " " + m.size() + " " + direct.getInt(8));
    }
}
