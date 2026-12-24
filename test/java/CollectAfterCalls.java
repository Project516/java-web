import java.lang.ref.WeakReference;

// Results of compiled calls must not keep an object alive once Java has dropped it.
public class CollectAfterCalls {
    static WeakReference<ThreadGroup> round() {
        ThreadGroup a = new ThreadGroup("a"), b = new ThreadGroup(a, "b"), c = new ThreadGroup(b, "c");
        if (a.activeGroupCount() + b.activeGroupCount() + c.activeGroupCount() != 3) throw new AssertionError();
        WeakReference<ThreadGroup> ref = new WeakReference<>(c);
        c = null;
        System.gc();
        return ref;
    }

    public static void main(String[] args) {
        int alive = 0;
        for (int i = 0; i < 100; i++) if (round().get() != null) alive++;
        System.out.println("alive " + alive);
    }
}
