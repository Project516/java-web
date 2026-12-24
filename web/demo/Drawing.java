public class Drawing {
    static double across = 3, down = 2, fade = 0.016;
    static int paper = 0xF5B82E, ink = 0x1D1B45;

    // Two pendulums swing and slowly lose energy.
    // Returns the picture, one int per pixel.
    public static int[] draw(int size, double turn) {
        float[] wet = new float[size * size];
        double mid = size / 2.0, reach = mid * 0.96;
        double t = 0;
        while (t < 100) {
            double swing = reach * Math.exp(-fade * t);
            double x = mid + swing * Math.sin(across * t + turn);
            double y = mid + swing * Math.sin((down + 0.004) * t + 0.9);
            dot(wet, size, x, y);
            t += 1.1 / (swing * Math.max(across, down));
        }
        int[] shades = new int[256];
        for (int i = 0; i < 256; i++) shades[i] = mix(i / 255f);
        int[] pixels = new int[size * size];
        for (int i = 0; i < pixels.length; i++) {
            pixels[i] = shades[Math.min(255, (int) (wet[i] * 255))];
        }
        return pixels;
    }

    // Shares a dot between the four pixels it touches.
    static void dot(float[] wet, int size, double x, double y) {
        int col = (int) x, row = (int) y, at = row * size + col;
        float right = (float) (x - col), low = (float) (y - row);
        wet[at] += (1 - right) * (1 - low);
        wet[at + 1] += right * (1 - low);
        wet[at + size] += (1 - right) * low;
        wet[at + size + 1] += right * low;
    }

    static int mix(float wet) {
        int color = 0;
        for (int shift = 0; shift < 24; shift += 8) {
            int from = paper >> shift & 255, to = ink >> shift & 255;
            color |= (int) (from + (to - from) * wet) << shift;
        }
        return color;
    }
}
