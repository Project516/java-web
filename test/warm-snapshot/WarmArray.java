import java.lang.foreign.MemorySegment;
import java.lang.foreign.ValueLayout;
import java.time.LocalDate;
import java.time.format.DateTimeFormatter;
import java.util.stream.Collectors;
import java.util.stream.IntStream;

public class WarmArray {
  static final long[] LONGS = new long[2];

  // One array, written and read as longs and as ints.
  public static String run() {
    // a warm snapshot is only saved once calls have loaded enough classes
    String day = LocalDate.of(2026, 1, 2).format(DateTimeFormatter.ofPattern("yyyy-MM-dd"));
    String list = IntStream.range(0, 3).mapToObj(i -> String.format("%02d", i)).collect(Collectors.joining(","));
    if (!(day + list).equals("2026-01-0200,01,02")) return day + list;

    MemorySegment ints = MemorySegment.ofArray(LONGS);
    LONGS[0] += 7;
    int seen = ints.get(ValueLayout.JAVA_INT, 0);
    ints.set(ValueLayout.JAVA_INT, 8, seen);
    return seen + " " + LONGS[1];
  }
}
