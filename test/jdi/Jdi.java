import com.sun.jdi.Bootstrap;
import com.sun.jdi.LocalVariable;
import com.sun.jdi.Location;
import com.sun.jdi.ObjectReference;
import com.sun.jdi.StackFrame;
import com.sun.jdi.VirtualMachine;
import com.sun.jdi.VirtualMachineManager;
import com.sun.jdi.connect.AttachingConnector;
import com.sun.jdi.connect.Connector;
import java.util.Map;
import java.util.TreeMap;

// Attaches a JDI to 127.0.0.1:<port>: the JDK's, or Eclipse JDT's (jdimodel.jar), which IDE
// debuggers such as java-debug run on.
final class Jdi {
  static VirtualMachine attach(String jdi, String port) throws Exception {
    VirtualMachineManager vmm = jdi.equals("eclipse")
        ? (VirtualMachineManager) Class.forName("org.eclipse.jdi.Bootstrap").getMethod("virtualMachineManager").invoke(null)
        : Bootstrap.virtualMachineManager();
    AttachingConnector socket = null;
    for (AttachingConnector c : vmm.attachingConnectors()) if (c.transport().name().equals("dt_socket")) socket = c;
    Map<String, Connector.Argument> a = socket.defaultArguments();
    a.get("hostname").setValue("127.0.0.1");
    a.get("port").setValue(port);
    return socket.attach(a);
  }

  static String where(Location l) {
    return l.declaringType().name() + "." + l.method().name() + ":" + l.lineNumber();
  }

  static Map<String, String> locals(StackFrame f) throws Exception {
    Map<String, String> out = new TreeMap<>();
    for (LocalVariable v : f.visibleVariables()) {
      // object ids differ between VMs
      var value = f.getValue(v);
      out.put(v.name(), value instanceof ObjectReference o ? o.referenceType().name() : String.valueOf(value));
    }
    return out;
  }
}
