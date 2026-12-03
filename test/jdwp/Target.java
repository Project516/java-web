// The program test/jdwp.test.ts debugs with jdb, on HotSpot and on java-web.
public class Target {
  static int counter;
  int x = 7;
  String name = "obj";
  double d = 2.5;
  long big = 1234567890123L;
  int[] data = {1, 2};

  int twice(int v) {
    int r = v * 2;
    return r;
  }

  static int sum(int n) {
    int total = 0;
    for (int i = 0; i < n; i++) {
      total += i;
    }
    return total;
  }

  static void fail(int depth) {
    if (depth == 0) {
      throw new IllegalStateException("boom");
    }
    fail(depth - 1);
  }

  public static void main(String[] args) throws Exception {
    byte b = 1;
    short s = 2;
    char c = 'c';
    int i = 3;
    long l = 4L;
    float f = 5.5f;
    double d = 6.25;
    boolean z = true;
    String str = "hello";
    int[] arr = {1, 2, 3};
    Target obj = new Target();
    counter = sum(4);
    int t = obj.twice(i);
    try {
      fail(2);
    } catch (IllegalStateException e) {
      counter++;
    }
    Thread w = new Thread(() -> counter++, "worker");
    w.start();
    w.join();
    fail(1);
  }
}
