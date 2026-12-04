// The debuggee: a loop a debugger stops in.
public class Counter {
  static int total;

  static int square(int n) {
    return n * n;
  }

  public static void main(String[] args) {
    for (int i = 1; i <= 3; i++) {
      int sq = square(i);
      total += sq;
    }
    System.out.println("total " + total);
  }
}
