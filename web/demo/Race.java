/** What both runtimes run in the race: it draws pictures and hands each one to the page. */
public class Race {
    static native void show(int[] pixels, int frame);

    public static void main(String[] args) {
        int size = Integer.parseInt(args[0]), frames = Integer.parseInt(args[1]);
        for (int i = 0; i < frames; i++) show(Drawing.draw(size, i * Math.PI / 60), i);
    }
}
