// Values that stay on the operand stack across stores, calls, comparisons and
// inlined code, in methods run often enough to be compiled.
public class OperandStack {
    static int calls;
    static int counter;

    static final class Box {
        int n;
        long wide;
        int[] data = new int[8];
        Box next;

        int bump() {
            n += 100;
            return 1;
        }
    }

    static class Shape {
        int sides() { return 3; }
    }

    static final class Square extends Shape {
        @Override int sides() { return 4; }
    }

    // values below and among the arguments of a virtual call, inlined with a guard
    static int twice(Shape s, int x) { return x + s.sides() * 2; }

    static int nested(Shape s, int x) { return 1000 + twice(s, x + 1); }

    static int checked(int x) {
        if (x < 0) throw new IllegalArgumentException("negative " + x);
        return x;
    }

    // the argument is overwritten, so it is not substituted
    static int halve(int x) {
        x /= 2;
        return x;
    }

    static int keep(Box b, int x) { return x; }

    static int postIncrement(int i) {
        int j = i++ + i;
        int k = j + j++;
        return i * 1000 + j * 10 + k;
    }

    static int fieldBeforeCall(Box b) {
        b.n = 7;
        int sum = b.n + b.bump();
        return sum * 1000 + b.n;
    }

    static int staticBeforeStore() {
        counter = 5;
        int a = counter + (counter = 40);
        return a + counter;
    }

    static int arrays(Box b, int i) {
        b.data[i] = i;
        b.data[i] += b.data[i] + 1;
        int k = i;
        b.data[k++] += k;
        b.data[k] = b.data[k - 1]++;
        return b.data[i] * 100 + b.data[k] + k;
    }

    static int compare(double a, double b, float c, float d, long e, long f, int g) {
        int r = 0;
        if (a < b) r |= 1;
        if (a <= b) r |= 2;
        if (a > b) r |= 4;
        if (a >= b) r |= 8;
        if (a == b) r |= 16;
        if (a != b) r |= 32;
        if (!(a < b)) r |= 64;
        if (!(a > b)) r |= 128;
        if (c < d) r |= 256;
        if (c <= d) r |= 512;
        if (c > d) r |= 1024;
        if (c >= d) r |= 2048;
        if (e < f) r |= 4096;
        if (e >= f) r |= 8192;
        if (g < e) r |= 16384;
        if (g == f) r |= 32768;
        boolean lt = a * 2 < b + 1, ge = e * e >= f - g;
        return r + (lt ? 65536 : 0) + (ge ? 131072 : 0);
    }

    static long longs(Box b, long x) {
        b.wide = x;
        long y = b.wide++ * 31 + (x << 3) + (x >>> 7) + (x >> (int) b.wide);
        int low = (int) y;
        return y ^ low ^ b.wide ^ (long) low * low;
    }

    static int types(Object o) {
        int r = o instanceof String ? 1 : 0;
        r += o instanceof Box ? 10 : 0;
        if (!(o instanceof Shape)) r += 100;
        return r;
    }

    static int chain(Box b) {
        return b
            .next
            .next
            .n;
    }

    static int element(Box b, int i) {
        int v =
            b.data
            [i];
        return v;
    }

    static int caught(Box b, int i) {
        int stage = 0;
        try {
            stage = 1;
            int v = b.data[i];
            stage = 2;
            v += b.next.n;
            stage = 3;
            v /= b.n;
            stage = 4;
            return v;
        } catch (RuntimeException e) {
            return -stage;
        }
    }

    static String where(RuntimeException e) {
        StackTraceElement top = e.getStackTrace()[0];
        return e.getClass().getSimpleName() + " " + top.getMethodName() + ":" + top.getLineNumber() + " " + e.getMessage();
    }

    public static void main(String[] args) {
        Box b = new Box();
        b.next = new Box();
        b.next.next = new Box();
        b.next.next.n = 9;
        Shape plain = new Shape();
        long total = 0;
        for (int i = 0; i < 3000; i++) {
            total += postIncrement(i);
            total += fieldBeforeCall(b);
            total += staticBeforeStore();
            total += arrays(b, i % 6);
            double a = i % 7 == 0 ? Double.NaN : i % 5;
            total += compare(a, i % 3, (float) a, i % 4, i % 11 - 5, i % 13 - 6, i % 9 - 4);
            total = total * 31 + longs(b, total);
            total += types(i % 3 == 0 ? "s" : i % 3 == 1 ? b : plain);
            total += chain(b) + element(b, i % 8);
            total += 3 * i + nested(plain, i) + halve(i + 1) + keep(b, i);
            total += i + checked(i);
            total += caught(b, i % 8);
        }
        System.out.println(total);
        // another receiver class, with values pending below the inlined calls
        Shape square = new Square();
        for (int i = 0; i < 100; i++) total += 7 * i + nested(i % 2 == 0 ? square : plain, i);
        System.out.println(total);
        for (int i = 0; i < 40; i++) {
            try {
                total += i + 5 * i + checked(20 - i);
            } catch (IllegalArgumentException e) {
                total += e.getMessage().length();
            }
        }
        System.out.println(total);
        System.out.println(caught(b, 8) + " " + caught(b, 0) + " " + caught(null, 0));
        b.n = 0;
        System.out.println(caught(b, 0));
        Box bare = new Box();
        bare.data = null;
        for (Box x : new Box[] {null, bare, b}) {
            try {
                System.out.println(chain(x));
            } catch (NullPointerException e) {
                System.out.println(where(e));
            }
            try {
                System.out.println(element(x, 9));
            } catch (RuntimeException e) {
                System.out.println(where(e));
            }
        }
        try {
            nested(null, 1);
        } catch (NullPointerException e) {
            System.out.println(where(e));
        }
    }
}
