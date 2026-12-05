import java.util.concurrent.locks.ReentrantLock;

// Small methods inlined while hot, whose slow paths had never run: a call that
// is too big to inline, a field whose class was never touched, a static call,
// and ReentrantLock's queue. They must still run once taken.
public class ColdPaths {
  static final class Rare {
    static int hits;
    int value = 7;
  }

  static int big(int x) {
    int s = 0;
    for (int i = 0; i < x; i++) s += i * x;
    return s;
  }

  static int fast(int x) {
    if (x < 0) return big(-x);
    return x + 1;
  }

  static Rare rare;

  static int field(int x) {
    if (x == -1) return rare.value + Rare.hits;
    return x * 2;
  }

  static int stat(int x) {
    if (x == -2) return Math.floorMod(x, 7) + Integer.parseInt("12");
    return x - 1;
  }

  static final ReentrantLock lock = new ReentrantLock();
  static int counter;

  static void locked() {
    lock.lock();
    try {
      counter++;
    } finally {
      lock.unlock();
    }
  }

  // a worker queued on the lock and parked there
  static boolean parked(Thread[] threads) {
    for (Thread t : threads) if (lock.hasQueuedThread(t) && t.getState() == Thread.State.WAITING) return true;
    return false;
  }

  static int outer(int x) { return fast(x) + field(x) + stat(x); }

  public static void main(String[] args) throws Exception {
    long sum = 0;
    for (int i = 0; i < 20000; i++) {
      sum += outer(i);
      locked();
    }
    System.out.println(sum + " " + counter);
    rare = new Rare();
    Rare.hits = 3;
    for (int x : new int[] {-5, -1, -2, 4, -1, -5}) System.out.println(x + " " + outer(x));

    // a waiter queues behind a held lock, so acquire, park and signalNext run
    Thread[] threads = new Thread[4];
    lock.lock();
    for (int t = 0; t < threads.length; t++) {
      threads[t] = new Thread(() -> {
        for (int i = 0; i < 5000; i++) locked();
      });
      threads[t].start();
    }
    try {
      for (int i = 0; i < 5000 && !parked(threads); i++) Thread.sleep(1);
      if (!parked(threads)) throw new AssertionError("no worker parked on the lock");
    } finally {
      lock.unlock();
    }
    for (Thread t : threads) t.join();
    System.out.println(counter + " " + lock.isLocked() + " " + lock.hasQueuedThreads());
    for (int i = 0; i < 20000; i++) sum += outer(i % 3 == 0 ? -(i % 5) : i);
    System.out.println(sum);
  }
}
