// A program that runs until it is killed, for attaching to with suspend=n.
public class Wait {
  static int counter;

  static void tick() {
    counter++;
  }

  public static void main(String[] args) throws Exception {
    while (true) {
      tick();
      Thread.sleep(20);
    }
  }
}
