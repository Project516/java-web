import java.util.List;

// ProcessHandle.current().info() of a VM with no host processes, as in a browser.
public class CurrentInfo {
  public static void main(String[] args) {
    var info = ProcessHandle.current().info();
    System.out.println(info.command().orElse("none"));
    System.out.println(info.arguments().map(List::of).orElse(List.of()));
    System.out.println(info.commandLine().orElse("none"));
    System.out.println(info.startInstant().isPresent() + " " + info.totalCpuDuration().isPresent() + " " + info.user().orElse("none"));
    System.out.println(ProcessHandle.current().isAlive() + " " + ProcessHandle.of(7).isPresent());
  }
}
