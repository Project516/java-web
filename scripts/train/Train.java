import java.io.ByteArrayOutputStream;
import java.util.ArrayList;
import java.util.List;
import javax.tools.ToolProvider;

// The build runs this to compile the JDK code it ships (src/savedcode.ts):
// javac on each command line, separated by "--".
public class Train {
  public static void main(String[] args) {
    List<String> command = new ArrayList<>();
    for (String a : args) {
      if (!a.equals("--")) command.add(a);
      else if (!command.isEmpty()) {
        javac(command);
        command.clear();
      }
    }
    if (!command.isEmpty()) javac(command);
  }

  private static void javac(List<String> command) {
    var messages = new ByteArrayOutputStream();
    int status = ToolProvider.getSystemJavaCompiler().run(null, messages, messages, command.toArray(String[]::new));
    // the command with -Xdiags:verbose compiles a broken source
    if (status != 0 && !command.contains("-Xdiags:verbose")) throw new IllegalStateException(messages.toString());
  }
}
