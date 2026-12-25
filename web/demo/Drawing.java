public class Drawing {
    static double across = 3, down = 2, fade = 0.016;
    static int paper = 0xF5B82E, ink = 0x1D1B45;

    // Two pendulums swing and slowly lose energy. Each loop
    // is farther away than the last: a cone that can turn.
    // Returns the picture, one int per pixel.
    public static int[] draw(int size, double turn) {
        float[] wet = new float[size * size];
        double mid = size / 2.0, reach = mid * 0.87;
        double step = 0.06 / Math.max(across, down);
        double cos = Math.cos(turn), sin = Math.sin(turn);
        double x = 0, y = 0;
        for (double t = 0; t < 100; t += step) {
            double swing = Math.exp(-fade * t), wide = swing * Math.sin(across * t), deep = swing - 0.5;
            double nextX = mid + reach * (wide * cos + deep * sin);
            double nextY = mid + reach * swing * Math.sin((down + 0.004) * t + 0.9);
            float near = (float) (0.65 + 0.3 * (deep * cos - wide * sin));
            if (t > 0) line(wet, size, x, y, nextX, nextY, (int) (reach * swing * 0.06) + 1, near);
            x = nextX;
            y = nextY;
        }
        int[] shades = new int[256];
        for (int i = 0; i < 256; i++) shades[i] = mix(i / 255f);
        int[] pixels = new int[size * size];
        for (int i = 0; i < pixels.length; i++) {
            pixels[i] = shades[Math.min(255, (int) (wet[i] * 255))];
        }
        return pixels;
    }

    static void line(float[] wet, int size, double x, double y, double toX, double toY, int dots, float near) {
        double right = (toX - x) / dots, low = (toY - y) / dots;
        for (int i = 0; i < dots; i++) dot(wet, size, x + right * i, y + low * i, near);
    }

    // Shares a dot between the four pixels it touches.
    static void dot(float[] wet, int size, double x, double y, float near) {
        int col = (int) x, row = (int) y, at = row * size + col;
        float right = near * (float) (x - col), left = near - right, low = (float) (y - row);
        wet[at] += left * (1 - low);
        wet[at + 1] += right * (1 - low);
        wet[at + size] += left * low;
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
