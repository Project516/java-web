import com.sun.jdi.Location;
import com.sun.jdi.ReferenceType;
import com.sun.jdi.StackFrame;
import com.sun.jdi.ThreadReference;
import com.sun.jdi.VirtualMachine;
import com.sun.jdi.event.BreakpointEvent;
import com.sun.jdi.event.ClassPrepareEvent;
import com.sun.jdi.event.Event;
import com.sun.jdi.event.EventSet;
import com.sun.jdi.event.StepEvent;
import com.sun.jdi.event.VMDeathEvent;
import com.sun.jdi.event.VMDisconnectEvent;
import com.sun.jdi.request.BreakpointRequest;
import com.sun.jdi.request.EventRequest;
import com.sun.jdi.request.StepRequest;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

// Hot code replace as java-debug's JavaHotCodeReplaceProvider does it: pops the frames down to the
// top one in the changed class, redefines the class, looks for obsolete methods on the stack, and
// steps into the popped thread. Each new version of Hot is <dir>/<version>/Hot.class:
//   field, method   add a field or a method, which HotSpot refuses
//   body            changes value; main and run compile to the same code (EMCP), so the frame
//                   of main stays EMCP and gets the breakpoints set in main
//   both            changes value and run, whose frame below the popped one becomes obsolete
public class Hcr {
  static VirtualMachine vm;
  static String dir;

  // the capabilities JDI deprecated are still answered
  @SuppressWarnings("deprecation")
  public static void main(String[] args) throws Exception {
    vm = Jdi.attach(args[0], args[1]);
    dir = args[2];
    System.out.println("can redefine " + vm.canRedefineClasses() + ", add methods " + vm.canAddMethod()
        + ", unrestricted " + vm.canUnrestrictedlyRedefineClasses() + ", pop " + vm.canPopFrames());
    var erm = vm.eventRequestManager();
    var prepare = erm.createClassPrepareRequest();
    prepare.addClassFilter("Hot");
    prepare.enable();
    int stops = 0;
    while (true) {
      EventSet set = vm.eventQueue().remove();
      boolean resume = true;
      for (Event e : set) {
        if (e instanceof ClassPrepareEvent cp) {
          stopAt(cp.referenceType(), 16);
        } else if (e instanceof BreakpointEvent b) {
          ThreadReference t = b.thread();
          ReferenceType hot = b.location().declaringType();
          System.out.println("breakpoint " + Jdi.where(b.location()) + " " + stack(t));
          stops++;
          if (stops == 1) {
            for (String v : List.of("field", "method")) {
              try {
                vm.redefineClasses(Map.of(hot, version(v)));
                System.out.println(v + ": redefined");
              } catch (Exception | LinkageError x) {
                System.out.println(v + ": " + x.getClass().getName() + ": " + x.getMessage());
              }
            }
            resume = replace(t, hot, "body");
            System.out.println("breakpoints left " + erm.breakpointRequests().size());
            stopAt(hot, 17);
          } else if (stops == 2) {
            erm.deleteEventRequest(b.request());
            stopAt(hot, 5);
          } else {
            resume = replace(t, hot, "both");
          }
        } else if (e instanceof StepEvent s) {
          erm.deleteEventRequest(s.request());
          ThreadReference t = s.thread();
          System.out.println("step " + Jdi.where(s.location()) + " " + Jdi.locals(t.frame(0)) + " " + stack(t));
        } else if (e instanceof VMDeathEvent) {
          System.out.println("vm death");
        } else if (e instanceof VMDisconnectEvent) {
          System.out.println("disconnected");
          set.resume();
          return;
        }
      }
      if (resume) set.resume();
    }
  }

  // java-debug's redefineClasses(); false when it resumed the thread to step into it
  static boolean replace(ThreadReference t, ReferenceType hot, String v) throws Exception {
    List<StackFrame> frames = t.frames();
    int affected = -1;
    for (int i = 0; i < frames.size() && affected < 0; i++) if (frames.get(i).location().declaringType().equals(hot)) affected = i;
    boolean popped = true;
    try {
      for (int n = affected; n >= 0; n--) t.popFrames(t.frame(0));
      System.out.println("popped to " + stack(t));
    } catch (Exception x) {
      popped = false;
      System.out.println("pop failed: " + x.getClass().getName() + ", " + stack(t));
    }
    vm.redefineClasses(Map.of(hot, version(v)));
    List<String> obsolete = new ArrayList<>();
    for (StackFrame f : t.frames()) {
      if (f.location().method().isObsolete()) obsolete.add(f.location().declaringType().name() + ":" + f.location().lineNumber());
    }
    System.out.println(v + ": redefined, obsolete " + obsolete + ", " + stack(t));
    if (!popped) return true;
    StepRequest step = vm.eventRequestManager().createStepRequest(t, StepRequest.STEP_LINE, StepRequest.STEP_INTO);
    for (String skip : List.of("java.*", "javax.*", "jdk.*", "sun.*")) step.addClassExclusionFilter(skip);
    step.setSuspendPolicy(EventRequest.SUSPEND_EVENT_THREAD);
    step.addCountFilter(1);
    step.enable();
    t.resume();
    return false;
  }

  static void stopAt(ReferenceType type, int line) throws Exception {
    BreakpointRequest bp = vm.eventRequestManager().createBreakpointRequest(type.locationsOfLine(line).get(0));
    bp.setSuspendPolicy(EventRequest.SUSPEND_EVENT_THREAD);
    bp.enable();
  }

  static byte[] version(String v) throws Exception {
    return Files.readAllBytes(Path.of(dir, v, "Hot.class"));
  }

  // obsolete frames have no method to name
  static List<String> stack(ThreadReference t) throws Exception {
    List<String> out = new ArrayList<>();
    for (StackFrame f : t.frames()) {
      Location l = f.location();
      out.add((l.method().isObsolete() ? "obsolete" : l.method().name()) + ":" + l.lineNumber());
    }
    return out;
  }
}
