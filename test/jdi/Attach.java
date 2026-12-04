import com.sun.jdi.Bootstrap;
import com.sun.jdi.ClassType;
import com.sun.jdi.IntegerValue;
import com.sun.jdi.LocalVariable;
import com.sun.jdi.ObjectReference;
import com.sun.jdi.Location;
import com.sun.jdi.ReferenceType;
import com.sun.jdi.StackFrame;
import com.sun.jdi.ThreadReference;
import com.sun.jdi.VirtualMachine;
import com.sun.jdi.VirtualMachineManager;
import com.sun.jdi.connect.AttachingConnector;
import com.sun.jdi.connect.Connector;
import com.sun.jdi.event.BreakpointEvent;
import com.sun.jdi.event.ClassPrepareEvent;
import com.sun.jdi.event.Event;
import com.sun.jdi.event.EventSet;
import com.sun.jdi.event.StepEvent;
import com.sun.jdi.event.VMDeathEvent;
import com.sun.jdi.event.VMDisconnectEvent;
import com.sun.jdi.event.VMStartEvent;
import com.sun.jdi.request.BreakpointRequest;
import com.sun.jdi.request.ClassPrepareRequest;
import com.sun.jdi.request.EventRequest;
import com.sun.jdi.request.StepRequest;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;

// A debugger on JDI: attaches to 127.0.0.1:<port>, stops at <class>:<line>, reads the locals,
// steps over a line, calls a static method, and lets the program finish.
public class Attach {
  public static void main(String[] args) throws Exception {
    String port = args[0], cls = args[1];
    int line = Integer.parseInt(args[2]);
    VirtualMachineManager vmm = Bootstrap.virtualMachineManager();
    AttachingConnector socket = null;
    for (AttachingConnector c : vmm.attachingConnectors()) if (c.transport().name().equals("dt_socket")) socket = c;
    Map<String, Connector.Argument> a = socket.defaultArguments();
    a.get("hostname").setValue("127.0.0.1");
    a.get("port").setValue(port);
    VirtualMachine vm = socket.attach(a);
    System.out.println("attached to " + vm.name().isEmpty() + " " + vm.version().isEmpty());

    ClassPrepareRequest prepare = vm.eventRequestManager().createClassPrepareRequest();
    prepare.addClassFilter(cls);
    prepare.setSuspendPolicy(EventRequest.SUSPEND_EVENT_THREAD);
    prepare.enable();
    // the VM waits suspended for the start event's set to resume; resuming it twice could
    // release a thread that a later event suspended
    boolean stepped = false;
    while (true) {
      EventSet set = vm.eventQueue().remove();
      for (Event e : set) {
        if (e instanceof ClassPrepareEvent cp) {
          ReferenceType type = cp.referenceType();
          List<Location> at = type.locationsOfLine(line);
          System.out.println("prepared " + type.name() + ", line " + line + " at " + at.size() + " location");
          BreakpointRequest bp = vm.eventRequestManager().createBreakpointRequest(at.get(0));
          bp.setSuspendPolicy(EventRequest.SUSPEND_EVENT_THREAD);
          bp.enable();
        } else if (e instanceof BreakpointEvent b) {
          ThreadReference t = b.thread();
          System.out.println("breakpoint " + where(b.location()) + " in " + t.name());
          System.out.println("locals " + locals(t.frame(0)));
          if (!stepped) {
            stepped = true;
            StepRequest step = vm.eventRequestManager().createStepRequest(t, StepRequest.STEP_LINE, StepRequest.STEP_OVER);
            step.addCountFilter(1);
            step.setSuspendPolicy(EventRequest.SUSPEND_EVENT_THREAD);
            step.enable();
          }
        } else if (e instanceof StepEvent s) {
          ThreadReference t = s.thread();
          System.out.println("step " + where(s.location()));
          System.out.println("locals " + locals(t.frame(0)));
          ClassType type = (ClassType) s.location().declaringType();
          var square = type.methodsByName("square").get(0);
          var r = (IntegerValue) type.invokeMethod(t, square, List.of(vm.mirrorOf(7)), ClassType.INVOKE_SINGLE_THREADED);
          System.out.println("square(7) = " + r.value());
          System.out.println("total = " + type.getValue(type.fieldByName("total")));
          vm.eventRequestManager().deleteEventRequest(s.request());
          vm.eventRequestManager().deleteAllBreakpoints();
        } else if (e instanceof VMStartEvent) {
          System.out.println("vm start");
        } else if (e instanceof VMDeathEvent) {
          System.out.println("vm death");
        } else if (e instanceof VMDisconnectEvent) {
          System.out.println("disconnected");
          set.resume();
          return;
        }
      }
      set.resume();
    }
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
