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
import com.sun.jdi.request.ClassPrepareRequest;
import com.sun.jdi.request.EventRequest;
import com.sun.jdi.request.StepRequest;
import java.util.ArrayList;
import java.util.List;

// Restart frame as java-debug's RestartFrameHandler does it: at a breakpoint in Frames.inner, pops
// frames down to the one to restart with ThreadReference.popFrames, then steps into with a count
// of 1 and resumes the thread. The first stop restarts inner, the second restarts outer, and the
// third tries to pop main, which has no Java caller.
public class Restart {
  public static void main(String[] args) throws Exception {
    VirtualMachine vm = Jdi.attach(args[0], args[1]);
    System.out.println("can pop frames " + vm.canPopFrames());
    var erm = vm.eventRequestManager();
    ClassPrepareRequest prepare = erm.createClassPrepareRequest();
    prepare.addClassFilter("Frames");
    prepare.enable();
    int stops = 0;
    while (true) {
      EventSet set = vm.eventQueue().remove();
      boolean resume = true;
      for (Event e : set) {
        if (e instanceof ClassPrepareEvent cp) {
          BreakpointRequest bp = erm.createBreakpointRequest(cp.referenceType().locationsOfLine(12).get(0));
          bp.setSuspendPolicy(EventRequest.SUSPEND_EVENT_THREAD);
          bp.enable();
        } else if (e instanceof BreakpointEvent b) {
          ThreadReference t = b.thread();
          System.out.println("breakpoint " + Jdi.where(b.location()) + " " + Jdi.locals(t.frame(0)) + " " + stack(t));
          stops++;
          if (stops == 3) {
            erm.deleteEventRequest(b.request());
            try {
              t.popFrames(t.frame(t.frameCount() - 1));
              System.out.println("popped main");
            } catch (Exception x) {
              System.out.println("pop main: " + x.getClass().getName() + ", " + stack(t));
            }
            continue;
          }
          StackFrame restart = t.frame(stops - 1);
          t.popFrames(restart);
          System.out.println("popped to " + stack(t) + ", " + Jdi.locals(t.frame(0)));
          StepRequest step = erm.createStepRequest(t, StepRequest.STEP_LINE, StepRequest.STEP_INTO);
          for (String skip : List.of("java.*", "javax.*", "jdk.*", "sun.*")) step.addClassExclusionFilter(skip);
          step.setSuspendPolicy(EventRequest.SUSPEND_EVENT_THREAD);
          step.addCountFilter(1);
          step.enable();
          t.resume();
          resume = false;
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

  static List<String> stack(ThreadReference t) throws Exception {
    List<String> out = new ArrayList<>();
    for (StackFrame f : t.frames()) out.add(f.location().method().name() + ":" + f.location().lineNumber());
    return out;
  }
}
