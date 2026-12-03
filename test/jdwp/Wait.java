// A program that runs until it is killed, for attaching to with suspend=n.
public class Wait {
  static int counter;

  static void tick() {
    counter++;
  }

  static int step(int i) {
    return i + 1;
  }

  // hot enough to be compiled, with step inlined
  static int burst() {
    int sum = 0;
    for (int i = 0; i < 5000; i++) {
      sum += step(i);
    }
    return sum;
  }

  public static void main(String[] args) throws Exception {
    while (true) {
      burst();
      tick();
      Thread.sleep(20);
    }
  }
}
