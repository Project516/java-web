// The debuggee of the pop frames session. outer is hot, so it runs compiled when inner stops. inner
// changes its argument and holds a lock where the debugger pops it; another thread takes the
// lock afterwards.
public class Frames {
  static final Object lock = new Object();
  static int calls;

  static int inner(int n) {
    n += 100;
    synchronized (lock) {
      calls++;
      return n * 2;
    }
  }

  static int outer(int n, boolean call) {
    return (call ? inner(n) : n) + 1;
  }

  public static void main(String[] args) throws Exception {
    long sum = 0;
    for (int i = 0; i < 3000; i++) sum += outer(i, false);
    System.out.println("sum " + sum);
    System.out.println("outer " + outer(5, true));
    Thread other = new Thread(() -> {
      synchronized (lock) {
        System.out.println("other thread has the lock");
      }
    });
    other.start();
    other.join();
    System.out.println("calls " + calls);
  }
}
