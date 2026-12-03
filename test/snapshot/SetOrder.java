import java.util.Set;

// Prints the iteration order of an unmodifiable set, which changes from start to start.
public class SetOrder {
    public static void main(String[] args) {
        System.out.println(String.join(" ", Set.of("a", "b", "c", "d", "e", "f", "g", "h", "i", "j",
            "k", "l", "m", "n", "o", "p", "q", "r", "s", "t")));
    }
}
