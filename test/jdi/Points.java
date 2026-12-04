// The debuggee of the watchpoint session: an instance and a static field, read and written in a loop.
public class Points {
  static int moves;
  int x;

  void move(int dx) {
    x += dx;
    moves++;
  }

  public static void main(String[] args) {
    Points a = new Points(), b = new Points();
    for (int i = 1; i <= 3; i++) {
      a.move(i);
      b.move(10 * i);
    }
    System.out.println("a.x " + a.x + ", b.x " + b.x + ", moves " + moves);
  }
}
