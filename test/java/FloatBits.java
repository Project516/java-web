// Math.abs and the raw bit conversions, called often enough to be compiled
public class FloatBits {
    static final double[] DOUBLES = {0.0, -0.0, 1.5, -1.5, Double.MIN_VALUE, -Double.MAX_VALUE,
        Double.POSITIVE_INFINITY, Double.NEGATIVE_INFINITY, Double.NaN, 1e300, -1e-300};
    static final float[] FLOATS = {0f, -0f, 2.25f, -2.25f, Float.MIN_VALUE, -Float.MAX_VALUE,
        Float.POSITIVE_INFINITY, Float.NEGATIVE_INFINITY, Float.NaN, 3e38f, -1e-38f};

    static long mix(double d, float f) {
        long h = Double.doubleToRawLongBits(Math.abs(d));
        // NaN payloads are left out: java-web keeps floats as JS numbers
        h = h * 31 + Double.doubleToRawLongBits(Double.longBitsToDouble((h ^ 0x5555L) & 0x7fefffffffffffffL));
        h = h * 31 + Float.floatToRawIntBits(Math.abs(f));
        h = h * 31 + Float.floatToRawIntBits(Float.intBitsToFloat(((int) h | 1) & 0x7f7fffff));
        return h;
    }

    public static void main(String[] args) {
        for (double d : DOUBLES) System.out.println(d + " " + Math.abs(d) + " " + Long.toHexString(Double.doubleToRawLongBits(Math.abs(d))));
        for (float f : FLOATS) System.out.println(f + " " + Math.abs(f) + " " + Integer.toHexString(Float.floatToRawIntBits(Math.abs(f))));
        long sum = 0;
        for (int i = 0; i < 200_000; i++) sum += mix(DOUBLES[i % DOUBLES.length] * (i & 7), FLOATS[i % FLOATS.length] * (i & 3));
        System.out.println(sum);
        double acc = 0;
        for (int i = 0; i < 200_000; i++) acc += Math.abs(i * 0.37 - 1000) - Math.abs(i * 0.11f - 500f);
        System.out.println(acc);
    }
}
