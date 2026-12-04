// The debuggee of the hot code replace session. run and value are hot, so they run compiled, with
// value inlined into run, when the debugger first redefines the class.
public class Hot {
  static int value(int n) {
    return n + 1;
  }

  static int run(int n) {
    return value(n);
  }

  public static void main(String[] args) {
    long sum = 0;
    for (int i = 0; i < 3000; i++) sum += run(i);
    System.out.println("sum " + sum);
    System.out.println("first " + run(1));
    System.out.println("second " + run(2));
    System.out.println("third " + run(3));
  }
}
