import java.util.Random;

// Math methods that run as natives: fma, which rounds once where a * b + c would round
// twice, overflow or lose bits; sqrt, floor, ceil and rint; and the StrictMath
// functions built on them.
public class MathExact {
    static final double[] D = {0.0, -0.0, 1, -1, 1.5, Math.PI, 1 + Math.ulp(1.0), 1 - Math.ulp(0.5), 0x1p-1074, 0x1.8p-1022,
        0x1p-540, 0x1.8p511, 0x1p1023, Double.MAX_VALUE, -Double.MAX_VALUE, Double.POSITIVE_INFINITY, Double.NEGATIVE_INFINITY, Double.NaN};
    static final float[] F = {0f, -0f, 1f, -1f, 1.5f, (float) Math.PI, 1 + Math.ulp(1f), 0x1p-149f, 0x1.8p-126f, 0x1p-75f,
        0x1p127f, Float.MAX_VALUE, -Float.MAX_VALUE, Float.POSITIVE_INFINITY, Float.NEGATIVE_INFINITY, Float.NaN};

    public static void main(String[] args) {
        long h = 0;
        for (double a : D) for (double b : D) for (double c : D) h = h * 31 + Double.doubleToLongBits(Math.fma(a, b, c));
        System.out.println("double edges " + Long.toHexString(h));
        h = 0;
        for (float a : F) for (float b : F) for (float c : F) h = h * 31 + Float.floatToIntBits(Math.fma(a, b, c));
        System.out.println("float edges " + Long.toHexString(h));

        Random r = new Random(7);
        h = 0;
        for (int i = 0; i < 20000; i++) {
            double a = r.nextDouble() - 0.5, b = r.nextDouble() * 1000;
            // near cancellation the low half of the product decides the result
            double c = i % 2 == 0 ? -a * b : r.nextGaussian();
            h = h * 31 + Double.doubleToLongBits(Math.fma(a, b, c));
        }
        System.out.println("double random " + Long.toHexString(h));
        h = 0;
        for (int i = 0; i < 20000; i++) {
            float a = r.nextFloat() - 0.5f, b = r.nextFloat() * 1000;
            float c = i % 2 == 0 ? -a * b : r.nextFloat();
            h = h * 31 + Float.floatToIntBits(Math.fma(a, b, c));
        }
        System.out.println("float random " + Long.toHexString(h));
        System.out.println(Math.fma(0.1, 10, -1) + " " + Math.fma(0.1f, 10f, -1f));

        double[] edges = {0.25, 0.5, 0.75, 1.5, 2.5, 3.5, 0x1p51 + 0.5, 0x1p52 - 0.5, 0x1p52, 0x1p53, 0x1.fffffffffffffp-2, Double.MIN_VALUE, Double.MIN_NORMAL};
        h = 0;
        for (int i = 0; i < D.length + 2 * edges.length + 20000; i++) {
            int j = i - D.length;
            double x = j < 0 ? D[i] : j < edges.length ? edges[j] : j < 2 * edges.length ? -edges[j - edges.length]
                : Double.longBitsToDouble(r.nextLong() & ~(0x7L << 60) | (long) (1000 + r.nextInt(80)) << 52);
            h = h * 31 + Double.doubleToLongBits(Math.floor(x)) + 7 * Double.doubleToLongBits(Math.ceil(x));
            h = h * 31 + Double.doubleToLongBits(Math.rint(x)) + 7 * Double.doubleToLongBits(Math.sqrt(x));
            h = h * 31 + Double.doubleToLongBits(StrictMath.floor(x)) + Double.doubleToLongBits(StrictMath.ceil(x))
                + Double.doubleToLongBits(StrictMath.rint(x)) + Double.doubleToLongBits(StrictMath.sqrt(Math.abs(x)));
        }
        System.out.println("rounding " + Long.toHexString(h));
        System.out.println(Math.floor(-0.5) + " " + Math.ceil(-0.5) + " " + Math.rint(-0.5) + " " + Math.rint(-0.0) + " " + Math.rint(2.5) + " " + Math.sqrt(-0.0));

        h = 0;
        for (int i = 0; i < 5000; i++) {
            double x = i < D.length ? D[i] : (r.nextDouble() - 0.5) * Math.pow(10, r.nextInt(12) - 4), y = r.nextGaussian() * 3;
            double[] v = {StrictMath.sin(x), StrictMath.cos(x), StrictMath.tan(x), StrictMath.asin(x), StrictMath.acos(x), StrictMath.atan(x),
                StrictMath.exp(x), StrictMath.log(x), StrictMath.log10(x), StrictMath.log1p(x), StrictMath.expm1(x), StrictMath.cbrt(x),
                StrictMath.sinh(x), StrictMath.cosh(x), StrictMath.tanh(x), StrictMath.atan2(x, y), StrictMath.pow(Math.abs(x), y),
                StrictMath.hypot(x, y), StrictMath.IEEEremainder(x, y)};
            for (double w : v) h = h * 31 + Double.doubleToLongBits(w);
        }
        System.out.println("fdlibm " + Long.toHexString(h));
    }
}
