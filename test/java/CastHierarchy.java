import java.util.*;

// checkcast, instanceof and catch clauses over classes, interfaces and arrays,
// hot enough to be compiled.
public class CastHierarchy {
    interface Named {}
    interface Loud extends Named {}
    static class Animal {}
    static class Dog extends Animal implements Named {}
    static class Puppy extends Dog {}
    static class Cat extends Animal implements Loud {}
    static class Stone {}

    static class Fault extends RuntimeException {}
    static class Deep extends Fault {}

    static int test(Object o) {
        int r = 0;
        if (o instanceof Object) r |= 1;
        if (o instanceof Animal) r |= 2;
        if (o instanceof Dog) r |= 4;
        if (o instanceof Puppy) r |= 8;
        if (o instanceof Cat) r |= 16;
        if (o instanceof Named) r |= 32;
        if (o instanceof Loud) r |= 64;
        if (o instanceof Object[]) r |= 128;
        if (o instanceof Animal[]) r |= 256;
        if (o instanceof Cloneable) r |= 512;
        if (o instanceof int[]) r |= 1024;
        if (o instanceof Number) r |= 2048;
        return r;
    }

    static String cast(Object o, int to) {
        try {
            Object c = switch (to) {
                case 0 -> (Animal) o;
                case 1 -> (Dog) o;
                case 2 -> (Puppy) o;
                case 3 -> (Named) o;
                case 4 -> (Animal[]) o;
                default -> (String) o;
            };
            return c == null ? "null" : "ok";
        } catch (ClassCastException e) {
            return e.getMessage();
        }
    }

    // HotSpot leaves the message out of an exception that compiled code throws often
    static boolean passed(String s) {
        return "ok".equals(s) || "null".equals(s);
    }

    static String caught(RuntimeException e) {
        try {
            throw e;
        } catch (Deep d) {
            return "deep";
        } catch (Fault f) {
            return "fault";
        } catch (RuntimeException r) {
            return "runtime";
        }
    }

    public static void main(String[] args) {
        Object[] values = {null, new Object(), new Animal(), new Dog(), new Puppy(), new Cat(), new Stone(), "s", 7,
            new Object[0], new Dog[0], new Named[0], new Puppy[1][1], new int[0]};
        int[] expect = new int[values.length];
        for (int i = 0; i < values.length; i++) expect[i] = test(values[i]);
        System.out.println(Arrays.toString(expect));
        System.out.println(Object.class.isAssignableFrom(Named.class) + " " + Named.class.isAssignableFrom(Object.class));
        boolean[][] passes = new boolean[values.length][6];
        for (int round = 0; round < 3000; round++) {
            for (int i = 0; i < values.length; i++) {
                if (test(values[i]) != expect[i]) throw new AssertionError("value " + i);
                for (int to = 0; to < 6; to++) {
                    String s = cast(values[i], to);
                    if (round == 0) {
                        passes[i][to] = passed(s);
                        System.out.println(i + " " + to + " " + s);
                    } else if (passed(s) != passes[i][to]) {
                        throw new AssertionError("cast " + i + " " + to + " " + s);
                    }
                }
            }
        }
        RuntimeException[] faults = {new Deep(), new Fault(), new IllegalStateException()};
        for (int round = 0; round < 3000; round++) {
            for (RuntimeException e : faults) {
                String s = caught(e);
                if (round % 1000 == 0) System.out.println(s);
            }
        }
    }
}
